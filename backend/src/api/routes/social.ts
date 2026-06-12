/**
 * Social Routes — backend/src/api/routes/social.ts
 *
 * POST   /social/follow             — follow a user
 * DELETE /social/follow/:uid        — unfollow
 * GET    /social/followers          — list current user's followers
 * GET    /social/following          — list current user's following
 * GET    /social/profile/:uid       — public profile
 * POST   /social/:genId/comment     — add comment
 * DELETE /social/comment/:id        — delete own comment
 * GET    /social/:genId/comments    — paginated comments
 * POST   /social/report             — report user/content
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, optionalAuth, getLocals } from '@/api/middleware/auth';
import { asyncHandler, sendSuccess, sendError, AppError } from '@/utils/errorHandler';
import { userService } from '@/services/firebase/firestore';
import { db, increment } from '@/services/firebase/admin';
import { logger } from '@/utils/logger';
import type { Follow, Like, Comment, PublicProfile } from '@visionmorph/shared';

const router = Router();

function nowISO(): string { return new Date().toISOString(); }

// ─────────────────────────────────────────────────────────────────────────────
// POST /social/follow
// ─────────────────────────────────────────────────────────────────────────────

router.post('/follow',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }      = getLocals(res);
    const { targetUid } = z.object({ targetUid: z.string().min(1) }).parse(req.body);

    if (uid === targetUid) {
      throw AppError.badRequest('You cannot follow yourself.');
    }

    const docId  = `${uid}_${targetUid}`;
    const ref    = db.collection('follows').doc(docId);
    const snap   = await ref.get();

    if (snap.exists) {
      sendSuccess(res, { followed: false, alreadyFollowing: true });
      return;
    }

    // Ensure target user exists
    const targetUser = await userService.getById(targetUid);
    if (!targetUser) throw AppError.notFound('User');

    const doc: Follow = {
      id:          docId,
      followerId:  uid,
      followingId: targetUid,
      createdAt:   nowISO(),
    };
    await ref.set(doc);

    // Increment counters
    await Promise.all([
      db.collection('users').doc(uid).update({
        'stats.totalFollowing': increment(1),
        updatedAt: nowISO(),
      }),
      db.collection('users').doc(targetUid).update({
        'stats.totalFollowers': increment(1),
        updatedAt: nowISO(),
      }),
    ]);

    // Notification to followed user
    await db.collection('notifications').add({
      userId:    targetUid,
      type:      'new_follower',
      title:     `${targetUser?.displayName ?? 'Someone'} followed you`,
      body:      'Check out their AI creations.',
      deepLink:  `/(main)/profile?uid=${uid}`,
      data:      { followerUid: uid, type: 'new_follower' },
      isRead:    false,
      createdAt: nowISO(),
    });

    sendSuccess(res, { followed: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /social/follow/:uid
// ─────────────────────────────────────────────────────────────────────────────

router.delete('/follow/:targetUid',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }       = getLocals(res);
    const { targetUid } = req.params as { targetUid: string };

    const docId = `${uid}_${targetUid}`;
    const snap  = await db.collection('follows').doc(docId).get();
    if (!snap.exists) { sendSuccess(res, { unfollowed: false }); return; }

    await db.collection('follows').doc(docId).delete();

    await Promise.all([
      db.collection('users').doc(uid).update({
        'stats.totalFollowing': increment(-1),
      }),
      db.collection('users').doc(targetUid).update({
        'stats.totalFollowers': increment(-1),
      }),
    ]);

    sendSuccess(res, { unfollowed: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /social/followers
// ─────────────────────────────────────────────────────────────────────────────

router.get('/followers',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = getLocals(res);
    const limit    = Math.min(parseInt(String(req.query['limit'] ?? '20'), 10), 50);
    const cursor   = req.query['cursor'] as string | undefined;

    let query = db.collection('follows')
      .where('followingId', '==', uid)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);

    if (cursor) {
      const cs = await db.collection('follows').doc(cursor).get();
      if (cs.exists) query = query.startAfter(cs);
    }

    const snap = await query.get();
    const hasMore = snap.docs.length > limit;
    const docs    = hasMore ? snap.docs.slice(0, limit) : snap.docs;
    const ids     = docs.map((d) => (d.data() as Follow).followerId);

    const profiles = await Promise.all(
      ids.map(async (id) => {
        const snap2 = await db.collection('publicProfiles').doc(id).get();
        return snap2.exists ? snap2.data() as PublicProfile : null;
      }),
    );

    sendSuccess(res, {
      items:      profiles.filter(Boolean),
      nextCursor: hasMore ? docs[docs.length - 1]?.id : undefined,
      hasMore,
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /social/following
// ─────────────────────────────────────────────────────────────────────────────

router.get('/following',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = getLocals(res);
    const limit    = Math.min(parseInt(String(req.query['limit'] ?? '20'), 10), 50);
    const cursor   = req.query['cursor'] as string | undefined;

    let query = db.collection('follows')
      .where('followerId', '==', uid)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);

    if (cursor) {
      const cs = await db.collection('follows').doc(cursor).get();
      if (cs.exists) query = query.startAfter(cs);
    }

    const snap    = await query.get();
    const hasMore = snap.docs.length > limit;
    const docs    = hasMore ? snap.docs.slice(0, limit) : snap.docs;
    const ids     = docs.map((d) => (d.data() as Follow).followingId);

    const profiles = await Promise.all(
      ids.map(async (id) => {
        const snap2 = await db.collection('publicProfiles').doc(id).get();
        return snap2.exists ? snap2.data() as PublicProfile : null;
      }),
    );

    sendSuccess(res, {
      items:      profiles.filter(Boolean),
      nextCursor: hasMore ? docs[docs.length - 1]?.id : undefined,
      hasMore,
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /social/profile/:uid
// ─────────────────────────────────────────────────────────────────────────────

router.get('/profile/:uid',
  optionalAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid: viewerUid } = getLocals(res);
    const { uid } = req.params as { uid: string };

    const snap = await db.collection('publicProfiles').doc(uid).get();
    if (!snap.exists) throw AppError.notFound('User');

    const profile = snap.data() as PublicProfile;
    let isFollowing = false;

    if (viewerUid && viewerUid !== uid) {
      const followSnap = await db.collection('follows').doc(`${viewerUid}_${uid}`).get();
      isFollowing = followSnap.exists;
    }

    sendSuccess(res, { profile, isFollowing });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /social/:genId/comment
// ─────────────────────────────────────────────────────────────────────────────

router.post('/:genId/comment',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }     = getLocals(res);
    const { genId }   = req.params as { genId: string };
    const { text }    = z.object({ text: z.string().min(1).max(500).trim() }).parse(req.body);

    // Ensure generation exists and is public
    const genSnap = await db.collection('generations').doc(genId).get();
    if (!genSnap.exists) throw AppError.notFound('Generation');

    const genData = genSnap.data() as { isPublic: boolean; userId: string };
    if (!genData.isPublic && genData.userId !== uid) throw AppError.forbidden();

    const ref = db.collection('comments').doc();
    const doc: Comment = {
      id:           ref.id,
      userId:       uid,
      generationId: genId,
      text,
      likes:        0,
      createdAt:    nowISO(),
      updatedAt:    nowISO(),
    };
    await ref.set(doc);
    await db.collection('generations').doc(genId).update({ comments: increment(1) });

    // Notify generation owner
    if (genData.userId !== uid) {
      const commenter = await userService.getById(uid);
      await db.collection('notifications').add({
        userId:    genData.userId,
        type:      'comment',
        title:     `${commenter?.displayName ?? 'Someone'} commented on your creation`,
        body:      text.slice(0, 80),
        deepLink:  `/(main)/generate/result?id=${genId}`,
        data:      { generationId: genId, commentId: ref.id, type: 'comment' },
        isRead:    false,
        createdAt: nowISO(),
      });
    }

    sendSuccess(res, { comment: doc }, 201);
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /social/comment/:id
// ─────────────────────────────────────────────────────────────────────────────

router.delete('/comment/:id',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = getLocals(res);
    const { id }   = req.params as { id: string };

    const snap = await db.collection('comments').doc(id).get();
    if (!snap.exists) throw AppError.notFound('Comment');

    const data = snap.data() as Comment;
    if (data.userId !== uid && !getLocals(res).isAdmin) throw AppError.forbidden();

    await db.collection('comments').doc(id).delete();
    await db.collection('generations').doc(data.generationId).update({
      comments: increment(-1),
    });

    sendSuccess(res, { deleted: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /social/:genId/comments
// ─────────────────────────────────────────────────────────────────────────────

router.get('/:genId/comments',
  optionalAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { genId }  = req.params as { genId: string };
    const limit      = Math.min(parseInt(String(req.query['limit'] ?? '20'), 10), 50);
    const cursor     = req.query['cursor'] as string | undefined;

    let query = db.collection('comments')
      .where('generationId', '==', genId)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);

    if (cursor) {
      const cs = await db.collection('comments').doc(cursor).get();
      if (cs.exists) query = query.startAfter(cs);
    }

    const snap    = await query.get();
    const hasMore = snap.docs.length > limit;
    const docs    = hasMore ? snap.docs.slice(0, limit) : snap.docs;

    const comments = await Promise.all(
      docs.map(async (d) => {
        const c     = { id: d.id, ...d.data() } as Comment;
        const uSnap = await db.collection('publicProfiles').doc(c.userId).get();
        return { ...c, user: uSnap.data() ?? null };
      }),
    );

    sendSuccess(res, {
      items:      comments,
      nextCursor: hasMore ? docs[docs.length - 1]?.id : undefined,
      hasMore,
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /social/report
// ─────────────────────────────────────────────────────────────────────────────

router.post('/report',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const body    = z.object({
      contentId:   z.string().min(1),
      contentType: z.enum(['generation', 'comment', 'user']),
      reason:      z.string().min(5).max(500),
    }).parse(req.body);

    await db.collection('reports').add({
      ...body,
      reporterUid: uid,
      status:      'pending',
      createdAt:   nowISO(),
    });

    sendSuccess(res, { reported: true });
  }),
);

export default router;
