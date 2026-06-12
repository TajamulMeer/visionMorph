/**
 * Admin Routes — backend/src/api/routes/admin.ts
 *
 * All routes require requireAuth + requireAdmin.
 *
 * GET    /admin/users               — paginated user list with filters
 * GET    /admin/users/:uid          — single user detail
 * PUT    /admin/users/:uid/ban      — ban user
 * PUT    /admin/users/:uid/unban    — unban user
 * PUT    /admin/users/:uid/plan     — override plan
 * PUT    /admin/users/:uid/credits  — grant/deduct credits
 * GET    /admin/revenue             — revenue metrics (Razorpay)
 * GET    /admin/generations         — all generations with filters
 * PUT    /admin/generations/:id/remove — soft-remove from public gallery
 * GET    /admin/reports             — pending moderation reports
 * PUT    /admin/reports/:id/resolve — resolve report
 * GET    /admin/stats               — dashboard summary stats
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin, getLocals } from '@/api/middleware/auth';
import { asyncHandler, sendSuccess, AppError } from '@/utils/errorHandler';
import { userService, generationService } from '@/services/firebase/firestore';
import { setAdminClaim } from '@/services/firebase/admin';
import { creditsService } from '@/services/payment/creditsService';
import { db } from '@/services/firebase/admin';
import { logger } from '@/utils/logger';

const router = Router();

// All admin routes require auth + admin claim
router.use(requireAuth);
router.use(requireAdmin);

function nowISO(): string { return new Date().toISOString(); }

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/stats — dashboard summary
// ─────────────────────────────────────────────────────────────────────────────

router.get('/stats',
  asyncHandler(async (_req: Request, res: Response) => {
    const [
      totalUsersSnap,
      todayUsersSnap,
      totalGensSnap,
      todayGensSnap,
      premiumUsersSnap,
      pendingReportsSnap,
    ] = await Promise.all([
      db.collection('users').count().get(),
      db.collection('users')
        .where('createdAt', '>=', new Date(Date.now() - 86400000).toISOString())
        .count().get(),
      db.collection('generations').count().get(),
      db.collection('generations')
        .where('createdAt', '>=', new Date(Date.now() - 86400000).toISOString())
        .count().get(),
      db.collection('users')
        .where('subscription.plan', 'in', ['weekly', 'monthly', 'yearly'])
        .count().get(),
      db.collection('reports')
        .where('status', '==', 'pending')
        .count().get(),
    ]);

    sendSuccess(res, {
      totalUsers:       totalUsersSnap.data().count,
      newUsersToday:    todayUsersSnap.data().count,
      totalGenerations: totalGensSnap.data().count,
      generationsToday: todayGensSnap.data().count,
      premiumUsers:     premiumUsersSnap.data().count,
      pendingReports:   pendingReportsSnap.data().count,
      conversionRate:   totalUsersSnap.data().count > 0
        ? ((premiumUsersSnap.data().count / totalUsersSnap.data().count) * 100).toFixed(2)
        : '0.00',
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/users
// ─────────────────────────────────────────────────────────────────────────────

router.get('/users',
  asyncHandler(async (req: Request, res: Response) => {
    const limit     = Math.min(parseInt(String(req.query['limit'] ?? '20'), 10), 100);
    const cursor    = req.query['cursor']    as string | undefined;
    const plan      = req.query['plan']      as string | undefined;
    const banned    = req.query['banned'] === 'true' ? true
      : req.query['banned'] === 'false'              ? false
      : undefined;
    const orderBy   = (req.query['orderBy']  as string) ?? 'createdAt';
    const orderDir  = (req.query['orderDir'] as 'asc' | 'desc') ?? 'desc';

    const result = await userService.list({
      limit,
      cursor,
      planFilter: plan,
      banFilter:  banned,
      orderBy,
      orderDir,
    });

    sendSuccess(res, result, 200, {
      pagination: {
        cursor,
        nextCursor: result.nextCursor,
        hasMore:    result.hasMore,
        limit,
      },
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/users/:uid
// ─────────────────────────────────────────────────────────────────────────────

router.get('/users/:uid',
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = req.params as { uid: string };
    const user    = await userService.requireById(uid);

    // Also fetch recent generations
    const { items: recentGenerations } = await generationService.getUserHistory({
      userId: uid, limit: 10,
    });

    // Credit transaction history
    const txSnap = await db.collection('creditTransactions')
      .where('userId', '==', uid)
      .orderBy('createdAt', 'desc')
      .limit(20)
      .get();
    const transactions = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

    sendSuccess(res, { user, recentGenerations, transactions });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /admin/users/:uid/ban
// ─────────────────────────────────────────────────────────────────────────────

router.put('/users/:uid/ban',
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }    = req.params as { uid: string };
    const { reason } = z.object({ reason: z.string().min(5).max(500) }).parse(req.body);
    const adminUid   = getLocals(res).uid;

    await userService.ban(uid, reason);
    logger.info('User banned by admin', { targetUid: uid, adminUid, reason });
    sendSuccess(res, { banned: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /admin/users/:uid/unban
// ─────────────────────────────────────────────────────────────────────────────

router.put('/users/:uid/unban',
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = req.params as { uid: string };
    const adminUid = getLocals(res).uid;

    await userService.unban(uid);
    logger.info('User unbanned by admin', { targetUid: uid, adminUid });
    sendSuccess(res, { unbanned: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /admin/users/:uid/plan — override subscription plan
// ─────────────────────────────────────────────────────────────────────────────

router.put('/users/:uid/plan',
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = req.params as { uid: string };
    const adminUid = getLocals(res).uid;
    const { plan, reason } = z.object({
      plan:   z.enum(['free', 'weekly', 'monthly', 'yearly']),
      reason: z.string().min(5).max(500),
    }).parse(req.body);

    await db.collection('users').doc(uid).update({
      'subscription.plan':     plan,
      'subscription.status':   'active',
      'subscription.platform': 'admin_grant',
      updatedAt:               nowISO(),
    });

    if (plan !== 'free') {
      await creditsService.setUnlimitedCredits(uid);
    }

    logger.info('Admin plan override', { targetUid: uid, adminUid, plan, reason });
    sendSuccess(res, { planUpdated: true, plan });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /admin/users/:uid/credits
// ─────────────────────────────────────────────────────────────────────────────

router.put('/users/:uid/credits',
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }   = req.params as { uid: string };
    const adminUid  = getLocals(res).uid;
    const { amount, reason } = z.object({
      amount: z.number().int().min(-10000).max(10000),
      reason: z.string().min(5).max(500),
    }).parse(req.body);

    if (amount > 0) {
      await creditsService.addCredits(uid, amount, 'admin_grant', `Admin grant: ${reason}`);
    } else {
      await creditsService.deductCredits(uid, Math.abs(amount), `Admin deduction: ${reason}`);
    }

    logger.info('Admin credits adjustment', { targetUid: uid, adminUid, amount, reason });
    const balance = await creditsService.getCreditBalance(uid);
    sendSuccess(res, { creditsAdjusted: true, newBalance: balance });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /admin/users/:uid/admin — grant admin role
// ─────────────────────────────────────────────────────────────────────────────

router.put('/users/:uid/admin',
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = req.params as { uid: string };
    const adminUid = getLocals(res).uid;

    await setAdminClaim(uid);
    await db.collection('users').doc(uid).update({ role: 'admin', updatedAt: nowISO() });

    logger.info('Admin claim granted', { targetUid: uid, grantedBy: adminUid });
    sendSuccess(res, { adminGranted: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/revenue
// ─────────────────────────────────────────────────────────────────────────────

router.get('/revenue',
  asyncHandler(async (req: Request, res: Response) => {
    const period = (req.query['period'] as string) ?? '30d';
    const days   = period === '7d' ? 7 : period === '90d' ? 90 : 30;
    const since  = new Date(Date.now() - days * 86400000).toISOString();

    const razorpaySnap = await db.collection('subscriptions')
      .where('platform', '==', 'razorpay')
      .where('createdAt', '>=', since)
      .get();

    const PLAN_PRICES: Record<string, number> = {
      weekly: 149, monthly: 499, yearly: 2999,
    };

    const calcRevenue = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => ({
      count:   docs.length,
      revenue: docs.reduce((sum, d) => {
        const plan = (d.data() as { plan?: string }).plan ?? 'free';
        return sum + (PLAN_PRICES[plan] ?? 0);
      }, 0),
    });

    const razorpay = calcRevenue(razorpaySnap.docs);

    sendSuccess(res, {
      period,
      razorpay,
      total: {
        count:   razorpay.count,
        revenue: razorpay.revenue,
      },
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/generations — all with filters
// ─────────────────────────────────────────────────────────────────────────────

router.get('/generations',
  asyncHandler(async (req: Request, res: Response) => {
    const limit  = Math.min(parseInt(String(req.query['limit']  ?? '20'), 10), 100);
    const cursor = req.query['cursor'] as string | undefined;
    const type   = req.query['type']   as string | undefined;
    const sortBy = (req.query['sortBy'] as 'likes' | 'createdAt') ?? 'createdAt';

    const result = await generationService.getPublicGallery({ limit, cursor, type, sortBy });
    sendSuccess(res, result, 200, {
      pagination: { cursor, nextCursor: result.nextCursor, hasMore: result.hasMore, limit },
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /admin/generations/:id/remove — remove from public gallery
// ─────────────────────────────────────────────────────────────────────────────

router.put('/generations/:id/remove',
  asyncHandler(async (req: Request, res: Response) => {
    const { id }    = req.params as { id: string };
    const adminUid  = getLocals(res).uid;
    const { reason } = z.object({ reason: z.string().min(5).max(500) }).parse(req.body);

    await db.collection('generations').doc(id).update({
      isPublic:        false,
      adminRemovedAt:  nowISO(),
      adminRemovedBy:  adminUid,
      adminRemoveReason: reason,
    });

    logger.info('Generation removed from gallery', { generationId: id, adminUid, reason });
    sendSuccess(res, { removed: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/reports — pending moderation queue
// ─────────────────────────────────────────────────────────────────────────────

router.get('/reports',
  asyncHandler(async (req: Request, res: Response) => {
    const limit  = Math.min(parseInt(String(req.query['limit'] ?? '20'), 10), 50);
    const status = (req.query['status'] as string) ?? 'pending';

    const snap = await db.collection('reports')
      .where('status', '==', status)
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .get();

    const reports = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    sendSuccess(res, { reports, count: reports.length });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /admin/reports/:id/resolve
// ─────────────────────────────────────────────────────────────────────────────

router.put('/reports/:id/resolve',
  asyncHandler(async (req: Request, res: Response) => {
    const { id }   = req.params as { id: string };
    const adminUid = getLocals(res).uid;
    const { action, notes } = z.object({
      action: z.enum(['dismissed', 'actioned']),
      notes:  z.string().max(500).optional(),
    }).parse(req.body);

    await db.collection('reports').doc(id).update({
      status:      action,
      resolvedBy:  adminUid,
      resolvedAt:  nowISO(),
      notes:       notes ?? null,
    });

    sendSuccess(res, { resolved: true, action });
  }),
);

export default router;
