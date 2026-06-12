/**
 * Rate Limiting Middleware — backend/src/api/middleware/rateLimit.ts
 *
 * Three tiers based on subscription plan:
 *   free    — 10 req/min for general API, 3 generations/hour
 *   pro     — 60 req/min for general API, unlimited generations
 *   admin   — no limits
 *
 * Uses Redis store (rate-limit-redis) for multi-instance consistency.
 * Falls back to in-memory store if Redis is unavailable.
 *
 * Adds standard rate limit headers:
 *   X-RateLimit-Limit
 *   X-RateLimit-Remaining
 *   X-RateLimit-Reset
 *   Retry-After
 */

import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';
import { Redis } from 'ioredis';
import { sendError } from '@/utils/errorHandler';
import { logger } from '@/utils/logger';
import type { Request, Response, NextFunction } from 'express';
import type { AuthLocals } from './auth';

// ─────────────────────────────────────────────────────────────────────────────
// REDIS CLIENT (shared instance)
// ─────────────────────────────────────────────────────────────────────────────

let redisClient: Redis | null = null;

function getRedis(): Redis | null {
  if (redisClient) return redisClient;
  const url = process.env.REDIS_URL;
  if (!url) return null;

  try {
    redisClient = new Redis(url, {
      password:         process.env.REDIS_PASSWORD || undefined,
      tls:              process.env.REDIS_TLS === 'true' ? {} : undefined,
      maxRetriesPerRequest: 3,
      lazyConnect:      true,
      enableReadyCheck: true,
    });

    redisClient.on('error', (err: Error) => {
      logger.warn('[Redis] Connection error:', { error: err.message });
    });

    return redisClient;
  } catch (err) {
    logger.warn('[Redis] Failed to initialise Redis client', { err });
    return null;
  }
}

function buildRedisStore(prefix: string): RedisStore | undefined {
  const client = getRedis();
  if (!client) return undefined;

  return new RedisStore({
    sendCommand: (...args: string[]) =>
      client.call(args[0]!, ...args.slice(1)) as Promise<number>,
    prefix: `rl:${prefix}:`,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// RATE LIMIT CONFIG
// ─────────────────────────────────────────────────────────────────────────────

const FREE_RPM  = parseInt(process.env.RATE_LIMIT_FREE_RPM  ?? '10', 10);
const PRO_RPM   = parseInt(process.env.RATE_LIMIT_PRO_RPM   ?? '60', 10);

// ─────────────────────────────────────────────────────────────────────────────
// KEY GENERATOR — uses uid if authenticated, IP if not
// ─────────────────────────────────────────────────────────────────────────────

function keyGenerator(req: Request, prefix: string): string {
  const uid = (req.res?.locals as Partial<AuthLocals>)?.uid;
  return uid ? `${prefix}:${uid}` : `${prefix}:ip:${req.ip ?? 'unknown'}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// PLAN-AWARE GENERAL API LIMITER
// ─────────────────────────────────────────────────────────────────────────────

export function createApiRateLimiter(): RateLimitRequestHandler {
  return rateLimit({
    windowMs:         60 * 1000,   // 1 minute window
    max:              (req) => {
      const locals = (req.res?.locals as Partial<AuthLocals>);
      if (locals?.isAdmin) return 0;   // Unlimited for admins
      const isPro  = ['weekly', 'monthly', 'yearly'].includes(locals?.plan ?? '');
      return isPro ? PRO_RPM : FREE_RPM;
    },
    keyGenerator:     (req) => keyGenerator(req as never, 'api'),
    store:            buildRedisStore('api'),
    standardHeaders:  true,
    legacyHeaders:    false,
    skip:             (req) => {
      // Skip rate limiting for webhook routes (they have their own signature verification)
      return req.path.startsWith('/webhooks/');
    },
    handler: (_req, res) => {
      sendError(res as never, 'RATE_LIMIT_EXCEEDED', 'Too many requests. Please wait before trying again.', 429);
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// GENERATION-SPECIFIC LIMITER (stricter — expensive AI ops)
// ─────────────────────────────────────────────────────────────────────────────

export function createGenerationRateLimiter(): RateLimitRequestHandler {
  const FREE_GEN_PER_HOUR = parseInt(
    process.env.RATE_LIMIT_GENERATION_FREE_PER_HOUR ?? '5', 10,
  );

  return rateLimit({
    windowMs:    60 * 60 * 1000,   // 1 hour window
    max:         (req) => {
      const locals = (req.res?.locals as Partial<AuthLocals>);
      if (locals?.isAdmin) return 0;
      const isPro = ['weekly', 'monthly', 'yearly'].includes(locals?.plan ?? '');
      return isPro ? 0 : FREE_GEN_PER_HOUR;   // 0 = unlimited for pro
    },
    keyGenerator:    (req) => keyGenerator(req as never, 'gen'),
    store:           buildRedisStore('gen'),
    standardHeaders: true,
    legacyHeaders:   false,
    handler: (_req, res) => {
      sendError(
        res as never,
        'GENERATION_LIMIT_REACHED',
        `Free plan allows ${FREE_GEN_PER_HOUR} generations per hour. Upgrade to Premium for unlimited.`,
        429,
      );
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// AUTH ROUTE LIMITER (prevent brute-force / OTP spam)
// ─────────────────────────────────────────────────────────────────────────────

export function createAuthRateLimiter(): RateLimitRequestHandler {
  return rateLimit({
    windowMs:    15 * 60 * 1000,   // 15-minute window
    max:         20,
    keyGenerator:(req) => req.ip ?? 'unknown',
    store:       buildRedisStore('auth'),
    standardHeaders: true,
    legacyHeaders:   false,
    handler: (_req, res) => {
      sendError(res as never, 'RATE_LIMIT_EXCEEDED', 'Too many authentication attempts. Please try again in 15 minutes.', 429);
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// PLAN-GATING MIDDLEWARE (not a rate limiter — blocks access by plan)
// ─────────────────────────────────────────────────────────────────────────────

export function requirePlan(
  ...allowedPlans: string[]
) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const locals = res.locals as Partial<AuthLocals>;
    const plan   = locals.plan ?? 'free';

    if (locals.isAdmin || allowedPlans.includes(plan)) {
      next();
      return;
    }

    const planLabel = allowedPlans.filter((p) => p !== 'free').join(' or ');
    sendError(
      res as never,
      'SUBSCRIPTION_REQUIRED',
      `This feature requires ${planLabel} subscription.`,
      402,
    );
  };
}
