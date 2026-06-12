/**
 * Backend Analytics — backend/src/utils/analytics.ts
 *
 * Server-side PostHog event tracking using posthog-node.
 * Complements mobile-side analytics with server-validated events:
 *   - Payment events (only trust server-side)
 *   - Generation pipeline metrics (latency, provider, cost)
 *   - API error rates
 *   - Cohort properties for A/B testing
 *
 * Key difference from mobile analytics:
 *   - Every event has a verified userId (from Firebase token)
 *   - Revenue events include actual payment amounts
 *   - Provider selection, latency data only the server knows
 *   - Never duplicates mobile events — different event namespace
 *
 * PostHog group analytics:
 *   - Groups are used for subscription-level analytics
 *     (all events from a user during their monthly subscription)
 *
 * Shutdown:
 *   Call analytics.shutdown() before process.exit() to flush the queue.
 */

import { PostHog } from 'posthog-node';
import { logger } from './logger';

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT SINGLETON
// ─────────────────────────────────────────────────────────────────────────────

let _posthog: PostHog | null = null;

function getPostHog(): PostHog | null {
  if (_posthog) return _posthog;

  const apiKey = process.env.POSTHOG_API_KEY;
  const host   = process.env.POSTHOG_HOST ?? 'https://app.posthog.com';

  if (!apiKey) {
    if (process.env.NODE_ENV === 'development') {
      logger.debug('[Analytics] PostHog not configured — events logged to console only');
    }
    return null;
  }

  _posthog = new PostHog(apiKey, {
    host,
    flushAt:       20,
    flushInterval: 30_000,
    disableGeoip:  false,
    fetch:         undefined,   // Use Node's built-in fetch (Node 18+)
  });

  return _posthog;
}

// ─────────────────────────────────────────────────────────────────────────────
// TYPED SERVER EVENT CATALOG
// ─────────────────────────────────────────────────────────────────────────────

export interface ServerEventMap {
  // API
  'api.request': {
    method:         string;
    path:           string;
    status:         number;
    duration_ms:    number;
    plan:           string;
    is_authenticated: boolean;
  };

  'api.error': {
    error_code:     string;
    error_message:  string;
    path:           string;
    method:         string;
    status:         number;
    plan:           string;
  };

  // Generation pipeline
  'generation.created': {
    generation_id:  string;
    template_id:    string;
    category:       string;
    type:           'photo' | 'video';
    resolution:     string;
    plan:           string;
    credits_cost:   number;
    queue:          string;
  };

  'generation.started': {
    generation_id:  string;
    provider:       string;
    model_key:      string;
    queue_wait_ms:  number;
  };

  'generation.completed': {
    generation_id:  string;
    provider:       string;
    model_key:      string;
    duration_ms:    number;
    resolution:     string;
    type:           'photo' | 'video';
    plan:           string;
    success:        boolean;
  };

  'generation.failed': {
    generation_id:  string;
    provider:       string;
    error_code:     string;
    attempt:        number;
    was_retried:    boolean;
    credits_refunded: number;
  };

  // Payments (server-only — always authoritative)
  'payment.trial_started': {
    platform:       'razorpay';
    plan:           string;
    amount:         number;
    currency:       string;
  };

  'payment.subscription_activated': {
    platform:       'razorpay' | 'apple' | 'google';
    plan:           string;
    amount:         number;
    currency:       string;
    is_trial:       boolean;
    is_renewal:     boolean;
  };

  'payment.subscription_cancelled': {
    platform:       string;
    plan:           string;
    days_subscribed: number;
    reason?:        string;
  };

  'payment.subscription_expired': {
    platform:       string;
    plan:           string;
    days_subscribed: number;
    converted:      boolean;
  };

  'payment.failed': {
    platform:       string;
    plan:           string;
    error_code:     string;
    amount:         number;
    attempt:        number;
  };

  'payment.refund': {
    platform:       string;
    amount:         number;
    reason:         string;
  };

  'payment.credit_pack_purchased': {
    platform:       'apple' | 'google' | 'razorpay';
    product_id:     string;
    credits:        number;
    amount:         number;
    currency:       string;
  };

  // Credits
  'credits.deducted': {
    amount:         number;
    balance_after:  number;
    reason:         string;
    generation_id?: string;
  };

  'credits.granted': {
    amount:         number;
    type:           string;
    balance_after:  number;
  };

  // Users
  'user.created': {
    auth_provider:  string;
    is_guest:       boolean;
    platform:       string;
  };

  'user.returned': {
    days_since_last: number;
    plan:            string;
    streak:          number;
  };

  'user.deleted': {
    plan:            string;
    days_registered: number;
    total_generations: number;
  };

  // Notifications
  'notification.sent': {
    type:           string;
    template:       string;
    platform:       string;
    success:        boolean;
  };

  // Jobs
  'job.completed': {
    job_name:       string;
    duration_ms:    number;
    affected_count: number;
  };
}

export type ServerEventName = keyof ServerEventMap;

// ─────────────────────────────────────────────────────────────────────────────
// TRACK EVENT
// ─────────────────────────────────────────────────────────────────────────────

export function trackServerEvent<T extends ServerEventName>(
  distinctId: string,
  event:      T,
  properties: ServerEventMap[T],
): void {
  const posthog = getPostHog();

  const enrichedProps = {
    ...(properties as Record<string, unknown>),
    $lib:         'visionmorph-backend',
    env:          process.env.NODE_ENV,
    app_version:  process.env.npm_package_version ?? '1.0.0',
  };

  if (!posthog) {
    if (process.env.NODE_ENV === 'development') {
      logger.debug('[Analytics] Server event', { event, distinctId, properties: enrichedProps });
    }
    return;
  }

  posthog.capture({
    distinctId,
    event: `server.${event}`,
    properties: enrichedProps,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// IDENTIFY USER (set/update user properties in PostHog)
// ─────────────────────────────────────────────────────────────────────────────

export function identifyServerUser(
  uid:        string,
  properties: {
    plan:          string;
    platform?:     string;
    is_premium:    boolean;
    is_guest:      boolean;
    created_at?:   string;
    streak?:       number;
    total_generations?: number;
  },
): void {
  const posthog = getPostHog();
  if (!posthog) return;

  posthog.identify({
    distinctId: uid,
    properties: {
      plan:              properties.plan,
      is_premium:        properties.is_premium,
      is_guest:          properties.is_guest,
      created_at:        properties.created_at,
      streak:            properties.streak,
      total_generations: properties.total_generations,
      $set_once: {
        first_seen: new Date().toISOString(),
      },
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// REVENUE TRACKING (PostHog revenue events)
// ─────────────────────────────────────────────────────────────────────────────

export function trackRevenue(
  uid:      string,
  amount:   number,
  currency: 'INR' | 'USD',
  plan:     string,
  platform: string,
): void {
  const posthog = getPostHog();
  if (!posthog) return;

  // Convert to USD for PostHog (approximate)
  const usdAmount = currency === 'INR' ? amount / 83 : amount;

  posthog.capture({
    distinctId: uid,
    event:      '$revenue',
    properties: {
      $revenue:    usdAmount,
      currency,
      plan,
      platform,
      inr_amount:  currency === 'INR' ? amount : undefined,
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// ANALYTICS MIDDLEWARE (Express)
// Tracks every API request as a server event
// ─────────────────────────────────────────────────────────────────────────────

import type { Request, Response, NextFunction } from 'express';
import type { AuthLocals } from '@/api/middleware/auth';

export function analyticsMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const startTime = Date.now();

    // Track after response is sent
    res.on('finish', () => {
      // Skip health checks and webhook routes (too noisy)
      if (req.path === '/health' || req.path.startsWith('/webhooks/')) return;

      const locals = res.locals as Partial<AuthLocals>;
      const uid    = locals.uid ?? 'anonymous';
      const plan   = locals.plan ?? 'free';

      const durationMs = Date.now() - startTime;
      const isError    = res.statusCode >= 400;

      if (isError) {
        trackServerEvent(uid, 'api.error', {
          error_code:    'HTTP_' + res.statusCode,
          error_message: res.statusMessage ?? '',
          path:          req.path,
          method:        req.method,
          status:        res.statusCode,
          plan,
        });
      }

      // Only track slow requests or errors in production (reduces noise)
      const IS_PROD = process.env.NODE_ENV === 'production';
      if (IS_PROD && !isError && durationMs < 1000) return;

      trackServerEvent(uid, 'api.request', {
        method:           req.method,
        path:             req.path,
        status:           res.statusCode,
        duration_ms:      durationMs,
        plan,
        is_authenticated: !!locals.uid,
      });
    });

    next();
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SHUTDOWN — flush queue before process exit
// ─────────────────────────────────────────────────────────────────────────────

export async function shutdownAnalytics(): Promise<void> {
  const posthog = _posthog;
  if (!posthog) return;

  try {
    await posthog.shutdown();
    logger.info('[Analytics] PostHog flushed and shut down');
  } catch (err) {
    logger.warn('[Analytics] PostHog shutdown error', { err });
  }
}
