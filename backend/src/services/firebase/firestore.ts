/**
 * Firestore Service — backend/src/services/firebase/firestore.ts
 *
 * Typed CRUD operations for every collection.
 * All functions throw AppError on failure so route handlers don't
 * need nested try/catch.
 *
 * Collections:
 *   users            — user profiles + subscription state
 *   generations      — AI job records
 *   subscriptions    — subscription history
 *   creditTransactions — credit ledger
 *   notifications    — push/in-app notifications
 *   publicProfiles   — public-safe user cache (written by this service)
 */

import * as admin from 'firebase-admin';
import { db, increment } from './admin';
import { AppError } from '@/utils/errorHandler';
import type {
  User,
  GenerationDocument,
  GenerationStatus,
  PublicProfile,
} from '@visionmorph/shared';

type DocumentData = admin.firestore.DocumentData;

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function nowISO(): string { return new Date().toISOString(); }

async function getDoc<T extends DocumentData>(
  collection: string,
  docId:      string,
): Promise<T | null> {
  const snap = await db.collection(collection).doc(docId).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() } as unknown as T;
}

async function requireDoc<T extends DocumentData>(
  collection: string,
  docId:      string,
  resource:   string,
): Promise<T> {
  const doc = await getDoc<T>(collection, docId);
  if (!doc) throw AppError.notFound(resource);
  return doc;
}

// ─────────────────────────────────────────────────────────────────────────────
// USER OPERATIONS
// ─────────────────────────────────────────────────────────────────────────────

export const userService = {

  async getById(uid: string): Promise<User | null> {
    return getDoc<User>('users', uid);
  },

  async requireById(uid: string): Promise<User> {
    return requireDoc<User>('users', uid, 'User');
  },

  async getByEmail(email: string): Promise<User | null> {
    const snap = await db
      .collection('users')
      .where('email', '==', email.toLowerCase().trim())
      .limit(1)
      .get();
    if (snap.empty) return null;
    const doc = snap.docs[0]!;
    return { id: doc.id, ...doc.data() } as unknown as User;
  },

  async create(uid: string, data: Omit<User, 'uid'>): Promise<User> {
    const user: User = { uid, ...data };
    await db.collection('users').doc(uid).set({
      ...user,
      createdAt: nowISO(),
      updatedAt: nowISO(),
    });

    // Seed public profile cache
    await userService.updatePublicProfile(uid, user);
    return user;
  },

  async update(uid: string, data: Partial<User>): Promise<void> {
    await db.collection('users').doc(uid).update({
      ...data,
      updatedAt: nowISO(),
    });

    // Invalidate public profile cache if relevant fields changed
    const profileFields: Array<keyof User> = ['displayName', 'photoURL', 'handle'];
    const needsProfileUpdate = profileFields.some((f) => f in data);
    if (needsProfileUpdate) {
      const user = await userService.getById(uid);
      if (user) await userService.updatePublicProfile(uid, user);
    }
  },

  async updateLastActive(uid: string): Promise<void> {
    await db.collection('users').doc(uid).update({
      lastActiveAt: nowISO(),
      updatedAt:    nowISO(),
    });
  },

  async updatePublicProfile(uid: string, user: User): Promise<void> {
    const profile: PublicProfile = {
      uid:         user.uid,
      displayName: user.displayName ?? '',
      handle:      user.handle,
      photoURL:    user.photoURL,
      plan:        user.subscription.plan as PublicProfile['plan'],
      stats: {
        totalGenerations: user.stats.totalGenerations,
        totalFollowers:   user.stats.totalFollowers,
        totalLikes:       user.stats.totalLikes,
      },
      streak: {
        current: user.streak.current,
        longest: user.streak.longest,
      },
    };
    await db.collection('publicProfiles').doc(uid).set(profile, { merge: true });
  },

  async incrementStats(uid: string, field: keyof User['stats'], by = 1): Promise<void> {
    await db.collection('users').doc(uid).update({
      [`stats.${field}`]: increment(by),
      updatedAt:          nowISO(),
    });
    // Update public profile counter too
    await db.collection('publicProfiles').doc(uid).update({
      [`stats.${field}`]: increment(by),
    }).catch(() => {});   // Non-fatal if profile doesn't exist yet
  },

  async list(params: {
    limit?:        number;
    cursor?:       string;
    planFilter?:   string;
    banFilter?:    boolean;
    orderBy?:      string;
    orderDir?:     'asc' | 'desc';
  }): Promise<{ items: User[]; nextCursor?: string; hasMore: boolean; total?: number }> {
    const { limit = 20, cursor, planFilter, orderBy = 'createdAt', orderDir = 'desc' } = params;

    let query: admin.firestore.Query = db
      .collection('users')
      .orderBy(orderBy, orderDir)
      .limit(limit + 1);   // +1 to detect if there are more

    if (planFilter) {
      query = query.where('subscription.plan', '==', planFilter);
    }
    if (params.banFilter !== undefined) {
      query = query.where('isBanned', '==', params.banFilter);
    }
    if (cursor) {
      const cursorDoc = await db.collection('users').doc(cursor).get();
      if (cursorDoc.exists) query = query.startAfter(cursorDoc);
    }

    const snap  = await query.get();
    const hasMore = snap.docs.length > limit;
    const docs  = hasMore ? snap.docs.slice(0, limit) : snap.docs;
    const items = docs.map((d) => ({ uid: d.id, ...d.data() } as User));
    const nextCursor = hasMore ? docs[docs.length - 1]?.id : undefined;

    return { items, nextCursor, hasMore };
  },

  async ban(uid: string, reason: string): Promise<void> {
    await db.collection('users').doc(uid).update({
      isBanned:    true,
      banReason:   reason,
      updatedAt:   nowISO(),
    });
  },

  async unban(uid: string): Promise<void> {
    await db.collection('users').doc(uid).update({
      isBanned:    false,
      banReason:   admin.firestore.FieldValue.delete(),
      updatedAt:   nowISO(),
    });
  },

  async addPushToken(uid: string, token: string): Promise<void> {
    await db.collection('users').doc(uid).update({
      pushTokens: admin.firestore.FieldValue.arrayUnion(token),
      updatedAt:  nowISO(),
    });
  },

  async removePushToken(uid: string, token: string): Promise<void> {
    await db.collection('users').doc(uid).update({
      pushTokens: admin.firestore.FieldValue.arrayRemove(token),
    });
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// GENERATION OPERATIONS
// ─────────────────────────────────────────────────────────────────────────────

export const generationService = {

  async getById(generationId: string): Promise<GenerationDocument | null> {
    return getDoc<GenerationDocument>('generations', generationId);
  },

  async requireById(generationId: string): Promise<GenerationDocument> {
    return requireDoc<GenerationDocument>('generations', generationId, 'Generation');
  },

  async create(data: Omit<GenerationDocument, 'id'>): Promise<GenerationDocument> {
    const ref = db.collection('generations').doc();
    const doc: GenerationDocument = {
      id:        ref.id,
      ...data,
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };
    await ref.set(doc);
    return doc;
  },

  async updateStatus(
    generationId: string,
    status:       GenerationStatus,
    extra?:       Partial<GenerationDocument>,
  ): Promise<void> {
    await db.collection('generations').doc(generationId).update({
      status,
      ...extra,
      updatedAt: nowISO(),
    });
  },

  async complete(
    generationId: string,
    result: {
      outputImageUrl?: string;
      outputVideoUrl?: string;
      thumbnailUrl?:   string;
      hdUrl?:          string;
      processingTimeMs?: number;
    },
  ): Promise<void> {
    await db.collection('generations').doc(generationId).update({
      status:          'complete',
      ...result,
      updatedAt:       nowISO(),
    });

    // Increment user generation counter
    const gen = await generationService.getById(generationId);
    if (gen?.userId) {
      const field = gen.type === 'video'
        ? 'stats.totalVideos'
        : 'stats.totalPhotos';
      await db.collection('users').doc(gen.userId).update({
        [field]:                    increment(1),
        'stats.totalGenerations':   increment(1),
        updatedAt:                  nowISO(),
      });
    }
  },

  async fail(generationId: string, error: { code: string; message: string }): Promise<void> {
    await db.collection('generations').doc(generationId).update({
      status:    'failed',
      error,
      updatedAt: nowISO(),
    });
  },

  async getUserHistory(params: {
    userId:   string;
    limit?:   number;
    cursor?:  string;
    type?:    string;
    status?:  GenerationStatus;
  }): Promise<{ items: GenerationDocument[]; nextCursor?: string; hasMore: boolean }> {
    const { userId, limit = 20, cursor, type, status } = params;
    let query: admin.firestore.Query = db
      .collection('generations')
      .where('userId', '==', userId)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);

    if (type)   query = query.where('type',   '==', type);
    if (status) query = query.where('status', '==', status);

    if (cursor) {
      const cs = await db.collection('generations').doc(cursor).get();
      if (cs.exists) query = query.startAfter(cs);
    }

    const snap    = await query.get();
    const hasMore = snap.docs.length > limit;
    const docs    = hasMore ? snap.docs.slice(0, limit) : snap.docs;
    const items   = docs.map((d) => ({ id: d.id, ...d.data() } as GenerationDocument));
    const nextCursor = hasMore ? docs[docs.length - 1]?.id : undefined;

    return { items, nextCursor, hasMore };
  },

  async getPublicGallery(params: {
    limit?:     number;
    cursor?:    string;
    category?:  string;
    type?:      string;
    sortBy?:    'likes' | 'createdAt';
  }): Promise<{ items: GenerationDocument[]; nextCursor?: string; hasMore: boolean }> {
    const { limit = 20, cursor, category, type, sortBy = 'createdAt' } = params;

    let query: admin.firestore.Query = db
      .collection('generations')
      .where('isPublic', '==', true)
      .where('status',   '==', 'complete')
      .orderBy(sortBy, 'desc')
      .limit(limit + 1);

    if (category) query = query.where('style.category', '==', category);
    if (type)     query = query.where('type', '==', type);

    if (cursor) {
      const cs = await db.collection('generations').doc(cursor).get();
      if (cs.exists) query = query.startAfter(cs);
    }

    const snap    = await query.get();
    const hasMore = snap.docs.length > limit;
    const docs    = hasMore ? snap.docs.slice(0, limit) : snap.docs;
    const items   = docs.map((d) => ({ id: d.id, ...d.data() } as GenerationDocument));
    const nextCursor = hasMore ? docs[docs.length - 1]?.id : undefined;

    return { items, nextCursor, hasMore };
  },

  async delete(generationId: string, userId: string): Promise<void> {
    const gen = await generationService.requireById(generationId);
    if (gen.userId !== userId) throw AppError.forbidden();
    await db.collection('generations').doc(generationId).delete();

    // Decrement user counter
    await db.collection('users').doc(userId).update({
      'stats.totalGenerations': increment(-1),
      updatedAt:                nowISO(),
    });
  },

  async toggleLike(
    generationId: string,
    userId:       string,
  ): Promise<{ liked: boolean; likeCount: number }> {
    const likeId  = `${userId}_${generationId}`;
    const likeRef = db.collection('likes').doc(likeId);
    const genRef  = db.collection('generations').doc(generationId);

    return db.runTransaction(async (tx) => {
      const likeSnap = await tx.get(likeRef);
      const genSnap  = await tx.get(genRef);

      if (!genSnap.exists) throw AppError.notFound('Generation');

      const currentLikes = (genSnap.data() as { likes?: number })?.likes ?? 0;

      if (likeSnap.exists) {
        tx.delete(likeRef);
        tx.update(genRef, { likes: Math.max(0, currentLikes - 1) });
        return { liked: false, likeCount: Math.max(0, currentLikes - 1) };
      }

      tx.set(likeRef, {
        id:           likeId,
        userId,
        generationId,
        createdAt:    nowISO(),
      });
      tx.update(genRef, { likes: currentLikes + 1 });

      // Increment owner's like count
      const ownerId = (genSnap.data() as GenerationDocument).userId;
      if (ownerId && ownerId !== userId) {
        const ownerRef = db.collection('users').doc(ownerId);
        tx.update(ownerRef, { 'stats.totalLikes': increment(1) });
      }

      return { liked: true, likeCount: currentLikes + 1 };
    });
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATION OPERATIONS
// ─────────────────────────────────────────────────────────────────────────────

export const notificationService = {

  async create(data: {
    userId:    string;
    type:      string;
    title:     string;
    body:      string;
    imageUrl?: string;
    deepLink?: string;
    data?:     Record<string, string>;
  }): Promise<string> {
    const ref = db.collection('notifications').doc();
    await ref.set({
      id:        ref.id,
      ...data,
      isRead:    false,
      createdAt: nowISO(),
    });
    return ref.id;
  },

  async markAllRead(userId: string): Promise<void> {
    const snap = await db
      .collection('notifications')
      .where('userId', '==', userId)
      .where('isRead', '==', false)
      .get();

    if (snap.empty) return;

    const batch = db.batch();
    snap.docs.forEach((d) => { batch.update(d.ref, { isRead: true }); });
    await batch.commit();
  },
};
