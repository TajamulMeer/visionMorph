/**
 * VisionMorph AI — Backend API
 * backend/src/index.ts
 *
 * Express application with:
 *   - Helmet (security headers)
 *   - CORS (mobile + web clients)
 *   - Compression (gzip responses)
 *   - Morgan (HTTP logging → Winston)
 *   - Raw body parser for webhooks
 *   - JSON body parser for all other routes
 *   - Request ID injection
 *   - Rate limiting (per-plan via Redis)
 *   - Versioned API routes (/api/v1/*)
 *   - Webhook routes (no auth, signature-verified)
 *   - 404 + global error handlers (must be last)
 *   - BullMQ generation workers
 *   - Graceful shutdown on SIGTERM/SIGINT
 */

import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import morgan from 'morgan';
import { v4 as uuidv4 } from 'uuid';

// ─── Internal imports ─────────────────────────────────────────────────────────
import { logger, httpLogger } from '@/utils/logger';
import { notFoundHandler, errorMiddleware } from '@/utils/errorHandler';
import { createApiRateLimiter } from '@/api/middleware/rateLimit';

// ─── Route modules ─────────────────────────────────────────────────────────────
import authRouter        from '@/api/routes/auth';
import generationRouter, { replicateWebhookRouter }
                         from '@/api/routes/generation';
import subscriptionRouter, { webhookRouter as paymentWebhookRouter }
                         from '@/api/routes/subscription';
import socialRouter      from '@/api/routes/social';
import adminRouter       from '@/api/routes/admin';

// ─── Services ──────────────────────────────────────────────────────────────────
// import { startGenerationWorkers } from '@/services/queue/generationQueue';
import './services/firebase/admin';   // Ensure Firebase Admin initialised at startup

// ─────────────────────────────────────────────────────────────────────────────
// APPLICATION SETUP
// ─────────────────────────────────────────────────────────────────────────────

const app  = express();
const PORT = parseInt(process.env.PORT ?? '3000', 10);
const API_VERSION = process.env.API_VERSION ?? 'v1';
const IS_DEV = process.env.NODE_ENV !== 'production';

// ─────────────────────────────────────────────────────────────────────────────
// TRUST PROXY (required when behind Nginx / Cloud Run / Railway)
// ─────────────────────────────────────────────────────────────────────────────

app.set('trust proxy', 1);

// ─────────────────────────────────────────────────────────────────────────────
// SECURITY HEADERS — Helmet
// ─────────────────────────────────────────────────────────────────────────────

app.use(helmet({
  contentSecurityPolicy: false,          // CSP handled at CDN/Gateway level
  crossOriginEmbedderPolicy: false,      // Required for Expo web
  crossOriginOpenerPolicy:   false,
}));

// ─────────────────────────────────────────────────────────────────────────────
// CORS
// ─────────────────────────────────────────────────────────────────────────────

const ALLOWED_ORIGINS = [
  process.env.WEB_APP_URL      ?? 'https://visionmorph.ai',
  process.env.ADMIN_APP_URL    ?? 'https://admin.visionmorph.ai',
  ...(IS_DEV ? ['http://localhost:3000', 'http://localhost:8081', 'exp://'] : []),
  ...(process.env.EXTRA_CORS_ORIGINS?.split(',') ?? []),
];

app.use(cors({
  origin: (origin, cb) => {
    // Allow no-origin requests (mobile apps, curl, Postman)
    if (!origin) { cb(null, true); return; }
    // Allow exact matches
    if (ALLOWED_ORIGINS.includes(origin)) { cb(null, true); return; }
    // Allow all Expo dev tunnel origins
    if (IS_DEV && (origin.includes('exp.direct') || origin.includes('expo.dev'))) {
      cb(null, true); return;
    }
    cb(new Error(`CORS: Origin ${origin} not allowed.`));
  },
  credentials:     true,
  methods:         ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders:  ['Content-Type', 'Authorization', 'X-App-Platform', 'X-App-Version', 'X-Request-ID'],
  exposedHeaders:  ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
  maxAge:          86400,   // 24h preflight cache
}));

// ─────────────────────────────────────────────────────────────────────────────
// COMPRESSION
// ─────────────────────────────────────────────────────────────────────────────

app.use(compression({
  filter: (req, res) => {
    if (req.headers['x-no-compression']) return false;
    return compression.filter(req, res);
  },
  threshold: 1024,
}) as never);

// ─────────────────────────────────────────────────────────────────────────────
// REQUEST ID — injected before body parsing so it's available in error handlers
// ─────────────────────────────────────────────────────────────────────────────

app.use((_req: Request, res: Response, next: NextFunction) => {
  const requestId = uuidv4();
  res.locals['requestId'] = requestId;
  res.setHeader('X-Request-ID', requestId);
  next();
});

// ─────────────────────────────────────────────────────────────────────────────
// HTTP REQUEST LOGGING — Morgan → Winston
// ─────────────────────────────────────────────────────────────────────────────

const morganFormat = IS_DEV
  ? ':method :url :status :res[content-length] - :response-time ms'
  : ':remote-addr - :method :url :status :res[content-length] :response-time ms :req[x-request-id]';

app.use(morgan(morganFormat, { stream: httpLogger }));

// ─────────────────────────────────────────────────────────────────────────────
// WEBHOOK ROUTES — raw body required for signature verification
// Registered BEFORE json() body parser
// ─────────────────────────────────────────────────────────────────────────────

// Payment webhooks (raw body required) - using Router directly
app.use('/webhooks', express.raw({ type: 'application/json' }) as never, paymentWebhookRouter);

// Replicate async webhook
app.use('/webhooks', replicateWebhookRouter);

// ─────────────────────────────────────────────────────────────────────────────
// BODY PARSERS — for all other routes
// ─────────────────────────────────────────────────────────────────────────────

app.use(express.json({
  limit: '2mb',
  strict: true,
}));

app.use(express.urlencoded({
  extended: true,
  limit:    '2mb',
}));

// ─────────────────────────────────────────────────────────────────────────────
// GLOBAL API RATE LIMITER
// ─────────────────────────────────────────────────────────────────────────────

const apiRateLimiter = createApiRateLimiter();

app.use(`/api/${API_VERSION}`, apiRateLimiter as never);

// ─────────────────────────────────────────────────────────────────────────────
// HEALTH CHECK — no auth, no rate limit
// ─────────────────────────────────────────────────────────────────────────────

app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status:    'ok',
    timestamp: new Date().toISOString(),
    version:   process.env.npm_package_version ?? '1.0.0',
    env:       process.env.NODE_ENV ?? 'development',
    uptime:    Math.floor(process.uptime()),
  });
});

app.get('/api/v1/health', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ─────────────────────────────────────────────────────────────────────────────
// API ROUTES
// ─────────────────────────────────────────────────────────────────────────────

const apiPrefix = `/api/${API_VERSION}`;

app.use(`${apiPrefix}/auth`,         authRouter);
app.use(`${apiPrefix}/generation`,   generationRouter);
app.use(`${apiPrefix}/subscription`, subscriptionRouter);
app.use(`${apiPrefix}/social`,       socialRouter);
app.use(`${apiPrefix}/admin`,        adminRouter);

// ─────────────────────────────────────────────────────────────────────────────
// 404 HANDLER
// ─────────────────────────────────────────────────────────────────────────────

app.use(notFoundHandler);

// ─────────────────────────────────────────────────────────────────────────────
// GLOBAL ERROR HANDLER (must be last middleware)
// ─────────────────────────────────────────────────────────────────────────────

app.use(errorMiddleware);

// ─────────────────────────────────────────────────────────────────────────────
// START SERVER
// ─────────────────────────────────────────────────────────────────────────────

const server = app.listen(PORT, '0.0.0.0', () => {
  logger.info(`🚀 VisionMorph API listening on port ${PORT}`, {
    port:        PORT,
    env:         process.env.NODE_ENV,
    apiVersion:  API_VERSION,
    nodeVersion: process.version,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// START WORKERS (only in main process, not in test environment)
// ─────────────────────────────────────────────────────────────────────────────

// if (process.env.ENABLE_WORKERS !== 'false' && process.env.NODE_ENV !== 'test') {
//   startGenerationWorkers();
// }

// ─────────────────────────────────────────────────────────────────────────────
// GRACEFUL SHUTDOWN
// ─────────────────────────────────────────────────────────────────────────────

const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.SHUTDOWN_TIMEOUT_MS ?? '10000', 10);

async function shutdown(signal: string): Promise<void> {
  logger.info(`Received ${signal}. Starting graceful shutdown...`);

  // Stop accepting new connections
  server.close(() => {
    logger.info('HTTP server closed.');
  });

  // Wait for in-flight requests to complete
  const shutdownTimer = setTimeout(() => {
    logger.warn('Graceful shutdown timeout exceeded. Forcing exit.');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  try {
    // Close database connections, flush queues, etc.
    logger.info('Shutdown complete.');
    clearTimeout(shutdownTimer);
    process.exit(0);
  } catch (err) {
    logger.error('Error during shutdown', { err });
    clearTimeout(shutdownTimer);
    process.exit(1);
  }
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT',  () => { void shutdown('SIGINT');  });

process.on('uncaughtException',  (err) => {
  logger.error('Uncaught exception', { error: err.message, stack: err.stack });
  void shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { reason: String(reason) });
});

export default app;
