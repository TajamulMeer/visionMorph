/**
 * Auth Routes — backend/src/api/routes/auth.ts
 *
 * POST /auth/sync          — verify Firebase token + sync user to Firestore
 * POST /auth/push-token    — register FCM push token
 * DELETE /auth/push-token  — remove FCM push token
 * GET  /auth/me            — current user profile
 * PUT  /auth/me            — update profile (displayName, handle)
 * POST /auth/logout        — revoke refresh tokens
 * DELETE /auth/account     — soft-delete account
 *
 * All routes require requireAuth middleware.
 */

import type { Request, Response } from 'express';
import { z } from 'zod';
import { requireAuth, getLocals } from '@/api/middleware/auth';
import { asyncHandler, sendSuccess, AppError } from '@/utils/errorHandler';
import { userService } from '@/services/firebase/firestore';
import { adminAuth, revokeRefreshTokens, db } from '@/services/firebase/admin';
import { logger } from '@/utils/logger';
import type { AuthProvider, Platform } from '@visionmorph/shared';

import { Router } from 'express';

const router = Router();

// ─────────────────────────────────────────────────────────────────────────────
// SCHEMAS
// ─────────────────────────────────────────────────────────────────────────────

const SyncSchema = z.object({
  displayName: z.string().min(1).max(60).optional(),
  photoURL:    z.string().url().max(500).optional(),
  platform:    z.enum(['ios', 'android', 'web']).optional(),
  appVersion:  z.string().max(20).optional(),
  timezone:    z.string().max(50).optional(),
});

const UpdateProfileSchema = z.object({
  displayName: z.string().min(2).max(60).trim().optional(),
  handle:      z.string().min(3).max(30).regex(/^[a-zA-Z0-9_]+$/, {
    message: 'Handle can only contain letters, numbers, and underscores.',
  }).optional(),
  bio:         z.string().max(200).optional(),
  photoURL:    z.string().url().max(500).optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /auth/sync — first call after sign-in; creates or refreshes user doc
// ─────────────────────────────────────────────────────────────────────────────

router.post('/sync',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const locals = getLocals(res);
    const body   = SyncSchema.parse(req.body);
    const uid    = locals.uid;

    let user = await userService.getById(uid);
    const isNewUser = !user;

    if (!user) {
      // First ever sign-in — fetch from Firebase Auth and create doc
      const firebaseUser = await adminAuth.getUser(uid);

      const handle = await generateUniqueHandle(
        firebaseUser.displayName ?? firebaseUser.email ?? 'creator',
      );

      user = await userService.create(uid, {
        email:       firebaseUser.email ?? null,
        displayName: body.displayName ?? firebaseUser.displayName ?? null,
        photoURL:    body.photoURL ?? firebaseUser.photoURL ?? null,
        handle,
        role:        'user',
        authProvider: detectProvider(firebaseUser) as AuthProvider,
        isVerified:  firebaseUser.emailVerified,
        isGuest:     locals.isGuest,
        isBanned:    false,
        subscription: {
          plan:     'free',
          status:   'active',
          platform: 'none' as Platform,
        },
        credits:          30,
        lifetimeCredits:  30,
        streak: {
          current:         0,
          longest:         0,
          lastClaimedAt:   null,
          totalDaysActive: 0,
        },
        referral: {
          code:           generateReferralCode(uid),
          referralsCount: 0,
          creditsEarned:  0,
        },
        stats: {
          totalGenerations: 0,
          totalPhotos:      0,
          totalVideos:      0,
          totalFollowers:   0,
          totalFollowing:   0,
          totalLikes:       0,
          totalShares:      0,
        },
        preferences: {
          defaultResolution:  'standard',
          defaultCreativity:  7,
          defaultSimilarity:  8,
          pushNotifications:  true,
          emailNotifications: true,
          showWatermark:      true,
          language:           'en',
          theme:              'dark',
          hapticFeedback:     true,
        },
        pushTokens:   [],
        createdAt:    new Date().toISOString(),
        updatedAt:    new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      });

      logger.info('New user created', { uid, handle });
    } else {
      // Returning user — update last active
      await userService.updateLastActive(uid);

      // Update display name / photo if provided
      const updates: Record<string, unknown> = {};
      if (body.displayName && body.displayName !== user.displayName) updates.displayName = body.displayName;
      if (body.photoURL    && body.photoURL    !== user.photoURL)    updates.photoURL    = body.photoURL;
      if (Object.keys(updates).length > 0) await userService.update(uid, updates);
    }

    sendSuccess(res, { user, isNewUser });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /auth/me
// ─────────────────────────────────────────────────────────────────────────────

router.get('/me',
  requireAuth,
  asyncHandler(async (_req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const user    = await userService.requireById(uid);
    sendSuccess(res, { user });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /auth/me — update profile fields
// ─────────────────────────────────────────────────────────────────────────────

router.put('/me',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const body    = UpdateProfileSchema.parse(req.body);

    // Check handle uniqueness
    if (body.handle) {
      const existing = await db.collection('users')
        .where('handle', '==', body.handle.toLowerCase())
        .where('uid', '!=', uid)
        .limit(1)
        .get();

      if (!existing.empty) {
        throw AppError.badRequest('This handle is already taken. Please choose another.');
      }

      body.handle = body.handle.toLowerCase();
    }

    await userService.update(uid, body);
    const user = await userService.requireById(uid);
    sendSuccess(res, { user });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /auth/push-token
// ─────────────────────────────────────────────────────────────────────────────

router.post('/push-token',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const { token } = z.object({ token: z.string().min(10) }).parse(req.body);
    await userService.addPushToken(uid, token);
    sendSuccess(res, { registered: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /auth/push-token
// ─────────────────────────────────────────────────────────────────────────────

router.delete('/push-token',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const { token } = z.object({ token: z.string().min(10) }).parse(req.body);
    await userService.removePushToken(uid, token);
    sendSuccess(res, { removed: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /auth/logout — revoke server-side refresh tokens
// ─────────────────────────────────────────────────────────────────────────────

router.post('/logout',
  requireAuth,
  asyncHandler(async (_req: Request, res: Response) => {
    const { uid } = getLocals(res);
    await revokeRefreshTokens(uid);
    sendSuccess(res, { loggedOut: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /auth/account — soft-delete; schedules hard delete via Cloud Function
// ─────────────────────────────────────────────────────────────────────────────

router.delete('/account',
  requireAuth,
  asyncHandler(async (_req: Request, res: Response) => {
    const { uid } = getLocals(res);

    // Soft-delete: mark deleted, revoke tokens
    await userService.update(uid, {
      isBanned:  true,
      deletedAt: new Date().toISOString(),
    } as never);

    await revokeRefreshTokens(uid);

    logger.info('Account soft-deleted', { uid });
    sendSuccess(res, { deleted: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

async function generateUniqueHandle(displayName: string): Promise<string> {
  const base = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 16) || 'creator';

  let handle = base;
  let suffix = 1;

  while (true) {
    const snap = await db.collection('users')
      .where('handle', '==', handle)
      .limit(1)
      .get();

    if (snap.empty) return handle;

    handle = `${base}${suffix}`;
    suffix++;

    if (suffix > 9999) {
      handle = `${base}${Math.floor(Math.random() * 90000) + 10000}`;
      break;
    }
  }

  return handle;
}

function generateReferralCode(uid: string): string {
  return uid.slice(0, 8).toUpperCase();
}

function detectProvider(user: import('firebase-admin').auth.UserRecord): string {
  const providers = user.providerData.map((p) => p.providerId);
  if (providers.includes('google.com'))  return 'google';
  if (providers.includes('apple.com'))   return 'apple';
  if (providers.includes('phone'))       return 'phone';
  if (providers.includes('password'))    return 'email';
  return 'guest';
}

export default router;
