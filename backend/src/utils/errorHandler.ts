/**
 * Error Handler — backend/src/utils/errorHandler.ts
 *
 * Centralised error handling for the Express app.
 *
 * Components:
 *   AppError         — typed application error with HTTP status + error code
 *   asyncHandler     — wraps async route handlers (eliminates try/catch boilerplate)
 *   notFoundHandler  — 404 middleware for unmatched routes
 *   errorMiddleware  — global error handler (must be registered last)
 *   sendSuccess      — typed success response helper
 *   sendError        — typed error response helper
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { logger, logError } from './logger';
import type { ApiResponse, ErrorCode } from '@visionmorph/shared';

// ─────────────────────────────────────────────────────────────────────────────
// APP ERROR CLASS
// ─────────────────────────────────────────────────────────────────────────────

export class AppError extends Error {
  public readonly requestId: string;

  constructor(
    public readonly code:       ErrorCode,
    public readonly message:    string,
    public readonly statusCode: number = 400,
    public readonly details?:   Record<string, unknown>,
    public readonly isOperational: boolean = true,   // false = unexpected/programmer error
  ) {
    super(message);
    this.name      = 'AppError';
    this.requestId = uuidv4();
    Error.captureStackTrace(this, this.constructor);
  }

  static notFound(resource: string): AppError {
    return new AppError('NOT_FOUND', `${resource} not found.`, 404);
  }

  static unauthorized(msg = 'Authentication required.'): AppError {
    return new AppError('AUTH_TOKEN_MISSING', msg, 401);
  }

  static forbidden(msg = 'You do not have permission to access this resource.'): AppError {
    return new AppError('FORBIDDEN', msg, 403);
  }

  static badRequest(msg: string, details?: Record<string, unknown>): AppError {
    return new AppError('VALIDATION_ERROR', msg, 400, details);
  }

  static rateLimited(): AppError {
    return new AppError('RATE_LIMIT_EXCEEDED', 'Too many requests. Please slow down.', 429);
  }

  static subscriptionRequired(feature: string): AppError {
    return new AppError(
      'SUBSCRIPTION_REQUIRED',
      `A premium subscription is required to use ${feature}.`,
      402,
    );
  }

  static creditsInsufficient(required: number, available: number): AppError {
    return new AppError(
      'CREDITS_INSUFFICIENT',
      `Insufficient credits. Required: ${required}, available: ${available}.`,
      402,
      { required, available },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ASYNC WRAPPER — eliminates try/catch in every route handler
// ─────────────────────────────────────────────────────────────────────────────

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// RESPONSE HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export function sendSuccess<T>(
  res:        Response,
  data:       T,
  statusCode: number = 200,
  meta?:      Partial<ApiResponse['meta']>,
): void {
  const requestId = (res.locals as { requestId?: string }).requestId ?? uuidv4();

  const response: ApiResponse<T> = {
    success: true,
    data,
    meta: {
      requestId,
      timestamp: new Date().toISOString(),
      version:   process.env.API_VERSION ?? 'v1',
      ...meta,
    },
  };

  res.status(statusCode).json(response);
}

export function sendError(
  res:        Response,
  code:       ErrorCode,
  message:    string,
  statusCode: number = 400,
  details?:   Record<string, unknown>,
): void {
  const requestId = (res.locals as { requestId?: string }).requestId ?? uuidv4();

  const response: ApiResponse<never> = {
    success: false,
    error: {
      code,
      message,
      details,
      requestId,
    },
  };

  res.status(statusCode).json(response);
}

// ─────────────────────────────────────────────────────────────────────────────
// 404 HANDLER — register before errorMiddleware
// ─────────────────────────────────────────────────────────────────────────────

export function notFoundHandler(req: Request, res: Response): void {
  sendError(res, 'NOT_FOUND', `Route ${req.method} ${req.path} not found.`, 404);
}

// ─────────────────────────────────────────────────────────────────────────────
// GLOBAL ERROR MIDDLEWARE — register LAST in Express app
// ─────────────────────────────────────────────────────────────────────────────

export function errorMiddleware(
  err:  Error | AppError,
  req:  Request,
  res:  Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next: NextFunction,
): void {
  const requestId = (res.locals as { requestId?: string }).requestId ?? uuidv4();

  // ── AppError (operational) ────────────────────────────────────────────────

  if (err instanceof AppError && err.isOperational) {
    if (err.statusCode >= 500) {
      logError('Operational server error', err, { requestId, path: req.path });
    } else {
      logger.warn(`Client error: ${err.message}`, {
        code:      err.code,
        status:    err.statusCode,
        path:      req.path,
        method:    req.method,
        requestId,
      });
    }

    res.status(err.statusCode).json({
      success: false,
      error: {
        code:      err.code,
        message:   err.message,
        details:   err.details,
        requestId: err.requestId ?? requestId,
      },
    } satisfies ApiResponse<never>);
    return;
  }

  // ── Zod validation error ──────────────────────────────────────────────────

  if (err.name === 'ZodError') {
    const zodErr = err as unknown as { issues: Array<{ path: string[]; message: string }> };
    const details = Object.fromEntries(
      zodErr.issues.map((i) => [i.path.join('.'), i.message]),
    );

    res.status(400).json({
      success: false,
      error: {
        code:    'VALIDATION_ERROR',
        message: 'Validation failed.',
        details,
        requestId,
      },
    } satisfies ApiResponse<never>);
    return;
  }

  // ── Express body-parser error ─────────────────────────────────────────────

  if ((err as { type?: string }).type === 'entity.too.large') {
    res.status(413).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Request body too large.', requestId },
    } satisfies ApiResponse<never>);
    return;
  }

  // ── Unknown/programmer error ──────────────────────────────────────────────

  logError('Unhandled error', err, {
    requestId,
    path:   req.path,
    method: req.method,
    body:   process.env.NODE_ENV !== 'production' ? req.body : '[HIDDEN]',
  });

  res.status(500).json({
    success: false,
    error: {
      code:    'INTERNAL_ERROR',
      message: process.env.NODE_ENV === 'production'
        ? 'An internal error occurred. Please try again.'
        : (err.message ?? 'Internal server error'),
      requestId,
    },
  } satisfies ApiResponse<never>);
}
