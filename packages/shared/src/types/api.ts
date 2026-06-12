/**
 * Generic API types — request/response wrappers, error codes
 * Used by both the mobile app (axios) and backend (Express)
 */

// ─────────────────────────────────────────────────────────────────────────────
// STANDARD API RESPONSE ENVELOPE
// Every backend endpoint returns this shape
// ─────────────────────────────────────────────────────────────────────────────

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: ApiError;
  meta?: ApiMeta;
}

export interface ApiError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
  requestId?: string;
}

export interface ApiMeta {
  requestId: string;
  timestamp: string;
  version: string;
  pagination?: PaginationMeta;
  rateLimit?: RateLimitMeta;
}

export interface PaginationMeta {
  cursor?: string;
  nextCursor?: string;
  hasMore: boolean;
  total?: number;
  limit: number;
}

export interface RateLimitMeta {
  limit: number;
  remaining: number;
  resetAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// ERROR CODES
// Machine-readable, client handles these for localised messages
// ─────────────────────────────────────────────────────────────────────────────

export type ErrorCode =
  // Auth
  | 'AUTH_TOKEN_MISSING'
  | 'AUTH_TOKEN_INVALID'
  | 'AUTH_TOKEN_EXPIRED'
  | 'AUTH_USER_NOT_FOUND'
  | 'AUTH_USER_BANNED'

  // Credits / Subscription
  | 'CREDITS_INSUFFICIENT'
  | 'SUBSCRIPTION_REQUIRED'
  | 'SUBSCRIPTION_PLAN_REQUIRED'
  | 'TRIAL_ALREADY_USED'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_WEBHOOK_INVALID'

  // Generation
  | 'GENERATION_NOT_FOUND'
  | 'GENERATION_LIMIT_REACHED'
  | 'GENERATION_TEMPLATE_NOT_FOUND'
  | 'GENERATION_TEMPLATE_PREMIUM'
  | 'GENERATION_IMAGE_INVALID'
  | 'GENERATION_IMAGE_TOO_LARGE'
  | 'GENERATION_IMAGE_NSFW'
  | 'GENERATION_AI_PROVIDER_ERROR'
  | 'GENERATION_QUEUE_FULL'
  | 'GENERATION_TIMEOUT'

  // Rate limiting
  | 'RATE_LIMIT_EXCEEDED'

  // General
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'MAINTENANCE_MODE';

// ─────────────────────────────────────────────────────────────────────────────
// HEALTH CHECK
// ─────────────────────────────────────────────────────────────────────────────

export interface HealthCheckResponse {
  status: 'ok' | 'degraded' | 'down';
  version: string;
  uptime: number;
  services: {
    firebase:    'ok' | 'error';
    redis:       'ok' | 'error';
    replicate:   'ok' | 'error';
    stability:   'ok' | 'error';
    runway:      'ok' | 'error';
    razorpay:    'ok' | 'error';
  };
  queue: {
    prioritySize: number;
    standardSize: number;
    activeWorkers: number;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ANALYTICS EVENTS (sent from mobile to backend or PostHog directly)
// ─────────────────────────────────────────────────────────────────────────────

export type AnalyticsEvent =
  | { event: 'screen_view';            properties: { screen: string; params?: Record<string, string> } }
  | { event: 'generation_started';     properties: { templateId: string; category: string; isPremium: boolean } }
  | { event: 'generation_complete';    properties: { generationId: string; durationMs: number; provider: string } }
  | { event: 'generation_failed';      properties: { templateId: string; errorCode: string } }
  | { event: 'paywall_shown';          properties: { trigger: string; currentPlan: string } }
  | { event: 'paywall_dismissed';      properties: { trigger: string } }
  | { event: 'trial_started';          properties: { platform: string } }
  | { event: 'subscription_started';   properties: { planId: string; platform: string; priceINR: number } }
  | { event: 'subscription_cancelled'; properties: { planId: string; reason?: string } }
  | { event: 'share_tapped';           properties: { generationId: string; platform: string } }
  | { event: 'style_selected';         properties: { templateId: string; isPremium: boolean } }
  | { event: 'credits_purchased';      properties: { packId: string; credits: number; priceINR: number } }
  | { event: 'referral_shared';        properties: { code: string } }
  | { event: 'streak_claimed';         properties: { day: number; creditsEarned: number } };
