/**
 * Logger — backend/src/utils/logger.ts
 *
 * Winston logger with:
 *   - Structured JSON output in production
 *   - Colourised pretty-print in development
 *   - Daily rotating file logs (error.log + combined.log)
 *   - Request ID correlation via AsyncLocalStorage
 *   - Sensitive field redaction
 *
 * Usage:
 *   import { logger } from '@/utils/logger';
 *   logger.info('Generation started', { generationId, userId, provider });
 *   logger.error('AI provider failed', { error, generationId });
 */

import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import { AsyncLocalStorage } from 'async_hooks';
import path from 'path';

// ─────────────────────────────────────────────────────────────────────────────
// REQUEST CONTEXT — stores requestId per async chain
// ─────────────────────────────────────────────────────────────────────────────

interface RequestContext {
  requestId: string;
  userId?:   string;
  path?:     string;
  method?:   string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

// ─────────────────────────────────────────────────────────────────────────────
// SENSITIVE FIELD REDACTION
// ─────────────────────────────────────────────────────────────────────────────

const SENSITIVE_FIELDS = new Set([
  'password', 'token', 'secret', 'key', 'authorization',
  'credit_card', 'cvv', 'ssn', 'receipt', 'purchaseToken',
  'razorpayCustomerId',
]);

function redactSensitive(obj: unknown, depth = 0): unknown {
  if (depth > 5 || obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((v) => redactSensitive(v, depth + 1));

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    if (SENSITIVE_FIELDS.has(key.toLowerCase())) {
      result[key] = '[REDACTED]';
    } else {
      result[key] = redactSensitive(val, depth + 1);
    }
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// FORMATS
// ─────────────────────────────────────────────────────────────────────────────

const IS_DEV = process.env.NODE_ENV !== 'production';

// Inject requestId from AsyncLocalStorage into every log entry
const contextFormat = winston.format((info) => {
  const ctx = requestContext.getStore();
  if (ctx) {
    info.requestId = ctx.requestId;
    if (ctx.userId) info.userId = ctx.userId;
  }
  return info;
});

// Redact sensitive fields from meta objects
const redactFormat = winston.format((info) => {
  const { level, message, timestamp, requestId, userId, ...meta } = info;
  return {
    level, message, timestamp, requestId, userId,
    ...redactSensitive(meta) as object,
  };
});

const devFormat = winston.format.combine(
  winston.format.colorize({ all: true }),
  winston.format.timestamp({ format: 'HH:mm:ss' }),
  winston.format.printf(({ timestamp, level, message, requestId, ...meta }) => {
    const reqId = requestId ? ` [${String(requestId).slice(0, 8)}]` : '';
    const metaStr = Object.keys(meta).length
      ? '\n  ' + JSON.stringify(meta, null, 2).replace(/\n/g, '\n  ')
      : '';
    return `${String(timestamp)} ${level}${reqId}: ${String(message)}${metaStr}`;
  }),
);

const prodFormat = winston.format.combine(
  contextFormat(),
  redactFormat(),
  winston.format.timestamp(),
  winston.format.json(),
);

// ─────────────────────────────────────────────────────────────────────────────
// TRANSPORTS
// ─────────────────────────────────────────────────────────────────────────────

const LOG_DIR = process.env.LOG_DIR ?? path.join(process.cwd(), 'logs');

const transports: winston.transport[] = [
  new winston.transports.Console({
    format: IS_DEV ? devFormat : prodFormat,
  }),
];

if (!IS_DEV) {
  // Error-only log
  transports.push(
    new DailyRotateFile({
      filename:      path.join(LOG_DIR, 'error-%DATE%.log'),
      datePattern:   'YYYY-MM-DD',
      level:         'error',
      maxFiles:      '14d',
      maxSize:       '20m',
      zippedArchive: true,
      format:        prodFormat,
    }),
  );

  // All levels
  transports.push(
    new DailyRotateFile({
      filename:      path.join(LOG_DIR, 'combined-%DATE%.log'),
      datePattern:   'YYYY-MM-DD',
      maxFiles:      '7d',
      maxSize:       '50m',
      zippedArchive: true,
      format:        prodFormat,
    }),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// LOGGER INSTANCE
// ─────────────────────────────────────────────────────────────────────────────

export const logger = winston.createLogger({
  level:             IS_DEV ? 'debug' : (process.env.LOG_LEVEL ?? 'info'),
  defaultMeta:       { service: 'visionmorph-api', env: process.env.NODE_ENV },
  transports,
  exceptionHandlers: transports,   // Catch uncaughtException
  rejectionHandlers: transports,   // Catch unhandledRejection
});

// ─────────────────────────────────────────────────────────────────────────────
// CONVENIENCE HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/** Log HTTP request summary — used by morgan stream */
export const httpLogger = {
  write: (message: string) => {
    logger.http(message.trim());
  },
};

/** Log AI generation lifecycle events */
export function logGeneration(
  event:   'started' | 'queued' | 'processing' | 'complete' | 'failed',
  meta:    { generationId: string; userId?: string; provider?: string; durationMs?: number; error?: unknown },
): void {
  const level = event === 'failed' ? 'error' : 'info';
  logger.log(level, `Generation ${event}`, { event: `generation.${event}`, ...meta });
}

/** Log payment events */
export function logPayment(
  event:   'trial_started' | 'subscription_activated' | 'payment_failed' | 'refund',
  meta:    { userId?: string; platform?: string; planId?: string; amount?: number; error?: unknown },
): void {
  logger.info(`Payment ${event}`, { event: `payment.${event}`, ...meta });
}

/** Structured error logging with stack trace */
export function logError(
  message: string,
  error:   unknown,
  meta?:   Record<string, unknown>,
): void {
  const err = error instanceof Error ? error : new Error(String(error));
  logger.error(message, {
    errorMessage: err.message,
    errorName:    err.name,
    stack:        IS_DEV ? err.stack : undefined,
    ...meta,
  });
}
