/**
 * Auth Middleware — backend/src/api/middleware/auth.ts
 *
 * Three variants:
 *   requireAuth      — rejects with 401 if no valid token
 *   optionalAuth     — attaches user if token present, continues if not
 *   requireAdmin     — rejects unless user has admin custom claim
 *
 * On success, sets on res.locals:
 *   uid        — Firebase UID
 *   email      — user email (from token)
 *   plan       — subscription plan ('free' | 'weekly' | 'monthly' | 'yearly')
 *   isAdmin    — boolean
 *   isGuest    — boolean (anonymous user)
 *   isBanned   — boolean (checked against Firestore)
 *
 * Token is expected in Authorization: Bearer <token>
 */

import type { Request, Response, NextFunction } from 'express';
import { verifyIdToken } from '@/services/firebase/admin';
import { db } from '@/services/firebase/admin';
import { AppError, asyncHandler } from '@/utils/errorHandler';
import { requestContext } from '@/utils/logger';
import { v4 as uuidv4 } from 'uuid';

// ─────────────────────────────────────────────────────────────────────────────
// TYPES — augment res.locals
// ─────────────────────────────────────────────────────────────────────────────

export interface AuthLocals {
  requestId: string;
  uid:       string;
  email:     string | null;
  plan:      string;
  isAdmin:   boolean;
  isGuest:   boolean;
  isBanned:  boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// EXTRACT TOKEN
// ─────────────────────────────────────────────────────────────────────────────

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  return token || null;
}

// ─────────────────────────────────────────────────────────────────────────────
// FETCH USER PLAN FROM FIRESTORE (cached in res.locals for this request)
// ─────────────────────────────────────────────────────────────────────────────

async function fetchUserPlanAndBanStatus(
  uid: string,
): Promise<{ plan: string; isBanned: boolean }> {
  try {
    const snap = await db.collection('users').doc(uid).get();

    if (!snap.exists) return { plan: 'free', isBanned: false };

    const data = snap.data() as {
      subscription?: { plan?: string };
      isBanned?: boolean;
    };

    return {
      plan:     data.subscription?.plan ?? 'free',
      isBanned: data.isBanned ?? false,
    };
  } catch {
    return { plan: 'free', isBanned: false };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// REQUIRE AUTH
// ─────────────────────────────────────────────────────────────────────────────

export const requireAuth = asyncHandler(
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const requestId = uuidv4();
    res.locals.requestId = requestId;

    const token = extractBearerToken(req);
    if (!token) throw AppError.unauthorized();

    let decoded;
    try {
      decoded = await verifyIdToken(token);
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === 'auth/id-token-expired') {
        throw new AppError('AUTH_TOKEN_EXPIRED', 'Token has expired. Please refresh.', 401);
      }
      if (e.code === 'auth/id-token-revoked') {
        throw new AppError('AUTH_TOKEN_INVALID', 'Token has been revoked. Please sign in again.', 401);
      }
      throw AppError.unauthorized('Invalid or malformed authentication token.');
    }

    const { plan, isBanned } = await fetchUserPlanAndBanStatus(decoded.uid);

    if (isBanned) {
      throw new AppError('AUTH_USER_BANNED', 'Your account has been suspended.', 403);
    }

    const locals = res.locals as Partial<AuthLocals>;
    locals.requestId = requestId;
    locals.uid       = decoded.uid;
    locals.email     = decoded.email ?? null;
    locals.plan      = plan;
    locals.isAdmin   = decoded.admin === true;
    locals.isGuest   = decoded.firebase?.sign_in_provider === 'anonymous';
    locals.isBanned  = isBanned;

    // Make requestId + userId available to Winston logger via AsyncLocalStorage
    requestContext.run({ requestId, userId: decoded.uid, path: req.path, method: req.method }, () => {
      next();
    });
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// OPTIONAL AUTH
// ─────────────────────────────────────────────────────────────────────────────

export const optionalAuth = asyncHandler(
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const requestId = uuidv4();
    res.locals.requestId = requestId;

    const token = extractBearerToken(req);
    if (!token) {
      requestContext.run({ requestId, path: req.path, method: req.method }, () => {
        next();
      });
      return;
    }

    try {
      const decoded = await verifyIdToken(token);
      const { plan, isBanned } = await fetchUserPlanAndBanStatus(decoded.uid);

      const locals = res.locals as Partial<AuthLocals>;
      locals.uid      = decoded.uid;
      locals.email    = decoded.email ?? null;
      locals.plan     = plan;
      locals.isAdmin  = decoded.admin === true;
      locals.isGuest  = decoded.firebase?.sign_in_provider === 'anonymous';
      locals.isBanned = isBanned;
    } catch {
      // Token invalid — continue as unauthenticated
    }

    requestContext.run({ requestId, path: req.path, method: req.method }, () => {
      next();
    });
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// REQUIRE ADMIN
// ─────────────────────────────────────────────────────────────────────────────

export const requireAdmin = asyncHandler(
  async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    const locals = res.locals as Partial<AuthLocals>;
    if (!locals.uid)      throw AppError.unauthorized();
    if (!locals.isAdmin)  throw AppError.forbidden('Admin access required.');
    next();
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// TYPED LOCALS ACCESSOR — avoids casting in route handlers
// ─────────────────────────────────────────────────────────────────────────────

export function getLocals(res: Response): AuthLocals {
  return res.locals as AuthLocals;
}
