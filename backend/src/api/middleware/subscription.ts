/**
 * Subscription Middleware — backend/src/api/middleware/subscription.ts
 *
 * Enforces plan and credit requirements on routes.
 * Must be placed AFTER requireAuth in the middleware chain.
 *
 * Exported:
 *   requirePremium         — blocks free-plan users
 *   requirePlan(plans[])   — blocks users not in the provided plan array
 *   requireCredits(n)      — deducts n credits atomically, rejects if insufficient
 *   trackGeneration        — records generation start, validates all preconditions
 */

import type { Request, Response, NextFunction } from 'express';
import { sendError } from '@/utils/errorHandler';
import { db, increment } from '@/services/firebase/admin';
import { logger } from '@/utils/logger';
import type { AuthLocals } from './auth';

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

const PREMIUM_PLANS = new Set(['weekly', 'monthly', 'yearly']);

function getLocals(res: Response): Partial<AuthLocals> {
  return res.locals as Partial<AuthLocals>;
}

function nowISO(): string {
  return new Date().toISOString();
}

// ─────────────────────────────────────────────────────────────────────────────
// REQUIRE PREMIUM — any paid plan
// ─────────────────────────────────────────────────────────────────────────────

export function requirePremium() {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const locals = getLocals(res);
    if (!locals.uid) { sendError(res, 'AUTH_TOKEN_MISSING', 'Authentication required.', 401); return; }

    if (locals.isAdmin || PREMIUM_PLANS.has(locals.plan ?? '')) {
      next();
      return;
    }

    sendError(
      res,
      'SUBSCRIPTION_REQUIRED',
      'This feature requires a Premium subscription. Upgrade at visionmorph.ai/paywall.',
      402,
    );
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// REQUIRE SPECIFIC PLAN(S)
// ─────────────────────────────────────────────────────────────────────────────

export function requirePlan(...allowedPlans: string[]) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const locals = getLocals(res);
    if (!locals.uid) { sendError(res, 'AUTH_TOKEN_MISSING', 'Authentication required.', 401); return; }

    if (locals.isAdmin || allowedPlans.includes(locals.plan ?? '')) {
      next();
      return;
    }

    const planList = allowedPlans.filter((p) => p !== 'free').join(' or ');
    sendError(
      res,
      'SUBSCRIPTION_REQUIRED',
      `This feature requires a ${planList} subscription.`,
      402,
    );
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// REQUIRE CREDITS — atomically deducts credits, rejects if insufficient
// Places deducted amount in res.locals.creditsCharged for downstream use
// ─────────────────────────────────────────────────────────────────────────────

export function requireCredits(amount: number) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const locals = getLocals(res);
    const uid    = locals.uid;
    if (!uid) { sendError(res, 'AUTH_TOKEN_MISSING', 'Authentication required.', 401); return; }

    // Admin and premium plans with unlimited credits bypass the check
    if (locals.isAdmin) { next(); return; }

    const userRef = db.collection('users').doc(uid);

    try {
      let success     = false;
      let newBalance  = 0;

      await db.runTransaction(async (tx) => {
        const snap = await tx.get(userRef);
        if (!snap.exists) { return; }

        const data    = snap.data() as { credits: number };
        const credits = data.credits;

        // -1 sentinel = unlimited
        if (credits === -1) { success = true; newBalance = -1; return; }

        if (credits < amount) { success = false; return; }

        newBalance = credits - amount;
        tx.update(userRef, {
          credits:   newBalance,
          updatedAt: nowISO(),
        });

        // Log transaction
        const txRef = db.collection('creditTransactions').doc();
        tx.set(txRef, {
          id:           txRef.id,
          userId:       uid,
          type:         'generation_deduct',
          amount:       -amount,
          balanceAfter: newBalance,
          description:  'Generation credit deduction',
          requestPath:  req.path,
          createdAt:    nowISO(),
        });

        success = true;
      });

      if (!success) {
        const snap = await userRef.get();
        const available = (snap.data() as { credits?: number })?.credits ?? 0;
        sendError(
          res,
          'CREDITS_INSUFFICIENT',
          `Insufficient credits. Required: ${amount}, available: ${available}.`,
          402,
          { required: amount, available },
        );
        return;
      }

      // Attach to locals for downstream handlers
      (res.locals as Record<string, unknown>).creditsCharged = amount;
      (res.locals as Record<string, unknown>).creditBalance  = newBalance;
      next();
    } catch (err) {
      logger.error('Credit deduction transaction failed', { uid, amount, err });
      sendError(res, 'INTERNAL_ERROR', 'Credit processing failed. Please try again.', 500);
    }
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// TRACK GENERATION — validates + increments pending counter
// Used at the start of a generation request before queuing
// ─────────────────────────────────────────────────────────────────────────────

export function trackGeneration() {
  return async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    const locals = getLocals(res);
    const uid    = locals.uid;
    if (!uid) { sendError(res, 'AUTH_TOKEN_MISSING', 'Authentication required.', 401); return; }

    try {
      await db.collection('users').doc(uid).update({
        'stats.pendingGenerations': increment(1),
        updatedAt: nowISO(),
      });

      // Store rollback function in locals for error recovery
      (res.locals as Record<string, unknown>).rollbackGeneration = async () => {
        try {
          await db.collection('users').doc(uid).update({
            'stats.pendingGenerations': increment(-1),
            updatedAt: nowISO(),
          });
        } catch (e) {
          logger.warn('Failed to rollback generation counter', { uid, err: e });
        }
      };

      next();
    } catch (err) {
      logger.error('Failed to track generation start', { uid, err });
      next(); // Non-fatal — proceed with generation
    }
  };
}
