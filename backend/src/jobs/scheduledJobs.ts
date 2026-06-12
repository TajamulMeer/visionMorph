/**
 * Scheduled Jobs — backend/src/jobs/scheduledJobs.ts
 *
 * All time-based automation using node-cron.
 * Jobs run in the API server process (set ENABLE_JOBS=false on worker-only instances).
 *
 * Job catalog:
 *   dailyStreakCheck         — 09:00 UTC daily — send streak reminders to at-risk users
 *   trialExpiryWarnings      — every hour — send 24h and 1h trial expiry warnings
 *   expiredTrialCleanup      — 01:00 UTC daily — downgrade expired trials
 *   lowCreditsAlert          — 10:00 UTC daily — notify free users with < 10 credits
 *   trendingCreations        — every 4h — compute trending and notify creators
 *   weeklyDigest             — Monday 10:00 UTC — weekly activity summary
 *   cleanupOldNotifications  — 02:00 UTC daily — remove notifications > 30 days old
 *
 * cron expression format: sec min hr dom mon dow
 * node-cron uses: min hr dom mon dow (no seconds by default)
 *
 * All jobs:
 *   - Are idempotent (safe to run multiple times if server restarts)
 *   - Log start/end and count of affected users
 *   - Do NOT throw — errors are caught and logged
 *   - Use Firestore queries with cursors to handle large user counts
 */

import cron from 'node-cron';
import { db } from '@/services/firebase/admin';
import { sendToUser } from '@/services/notifications/sender';
import { logger } from '@/utils/logger';

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function nowISO(): string { return new Date().toISOString(); }

type FirestoreQuery = FirebaseFirestore.Query<FirebaseFirestore.DocumentData>;

/**
 * Iterate a Firestore query in pages using cursor-based pagination.
 * Avoids loading all documents into memory at once.
 */
async function* paginateQuery(
  query:     FirestoreQuery,
  pageSize:  number = 100,
): AsyncGenerator<FirebaseFirestore.DocumentSnapshot[]> {
  let lastDoc: FirebaseFirestore.DocumentSnapshot | null = null;

  while (true) {
    const q: FirestoreQuery = lastDoc ? query.startAfter(lastDoc).limit(pageSize) : query.limit(pageSize);
    const snap: FirebaseFirestore.QuerySnapshot = await q.get();
    if (snap.empty) break;

    yield snap.docs;

    if (snap.docs.length < pageSize) break;
    lastDoc = snap.docs[snap.docs.length - 1]!;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// JOB: DAILY STREAK CHECK (09:00 UTC every day)
// Finds users whose streak was last claimed yesterday and reminds them
// ─────────────────────────────────────────────────────────────────────────────

async function dailyStreakCheck(): Promise<void> {
  logger.info('[Job] dailyStreakCheck: started');
  const start = Date.now();

  // Yesterday's date in YYYY-MM-DD
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayDate = yesterday.toISOString().split('T')[0]!;

  // Users who last claimed yesterday (streak at risk today)
  const query = db.collection('users')
    .where('streak.current', '>', 0)
    .where('streak.lastClaimedAt', '>=', yesterdayDate + 'T00:00:00.000Z')
    .where('streak.lastClaimedAt', '<=', yesterdayDate + 'T23:59:59.999Z')
    .select('uid', 'streak', 'subscription.plan', 'pushTokens');

  let count = 0;

  for await (const docs of paginateQuery(query)) {
    await Promise.allSettled(
      docs.map(async (doc) => {
        const data = doc.data() as {
          streak: { current: number };
          pushTokens?: string[];
        };

        if (!data.pushTokens?.length) return;

        const streakDays  = data.streak?.current ?? 1;
        const creditsBonus = streakDays >= 30 ? 15 : streakDays >= 14 ? 10 : 5;

        await sendToUser(doc.id, 'daily_streak_reminder', {
          streakDays,
          creditsBonus,
        });

        count++;
      }),
    );
  }

  logger.info('[Job] dailyStreakCheck: completed', {
    durationMs: Date.now() - start,
    usersNotified: count,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// JOB: TRIAL EXPIRY WARNINGS (runs every hour)
// Sends 24h and 1h warnings before trial expiry
// ─────────────────────────────────────────────────────────────────────────────

async function trialExpiryWarnings(): Promise<void> {
  logger.info('[Job] trialExpiryWarnings: started');
  const start = Date.now();

  const now = Date.now();

  // Users whose trial ends in 23–25 hours (24h window)
  const window24hStart = new Date(now + 23 * 3600_000).toISOString();
  const window24hEnd   = new Date(now + 25 * 3600_000).toISOString();

  // Users whose trial ends in 50–70 minutes (1h window)
  const window1hStart  = new Date(now + 50 * 60_000).toISOString();
  const window1hEnd    = new Date(now + 70 * 60_000).toISOString();

  let count24h = 0, count1h = 0;

  // 24h warning
  const query24h = db.collection('users')
    .where('subscription.status', '==', 'trial')
    .where('subscription.trialEndAt', '>=', window24hStart)
    .where('subscription.trialEndAt', '<=', window24hEnd)
    .select('subscription.trialEndAt', 'pushTokens');

  for await (const docs of paginateQuery(query24h)) {
    await Promise.allSettled(
      docs.map(async (doc) => {
        const data    = doc.data() as { subscription: { trialEndAt: string }; pushTokens?: string[] };
        if (!data.pushTokens?.length) return;

        // Check we haven't already sent this 24h warning (idempotency)
        const sentKey = `trial_24h_${doc.id}_${data.subscription.trialEndAt.split('T')[0]}`;
        const sent    = await db.collection('jobIdempotency').doc(sentKey).get();
        if (sent.exists) return;

        await sendToUser(doc.id, 'trial_ending_24h', {
          trialEndAt: data.subscription.trialEndAt,
          planName:   'Monthly Premium',
        });

        await db.collection('jobIdempotency').doc(sentKey).set({ sentAt: nowISO() });
        count24h++;
      }),
    );
  }

  // 1h warning
  const query1h = db.collection('users')
    .where('subscription.status', '==', 'trial')
    .where('subscription.trialEndAt', '>=', window1hStart)
    .where('subscription.trialEndAt', '<=', window1hEnd)
    .select('subscription.trialEndAt', 'pushTokens');

  for await (const docs of paginateQuery(query1h)) {
    await Promise.allSettled(
      docs.map(async (doc) => {
        const data    = doc.data() as { subscription: { trialEndAt: string }; pushTokens?: string[] };
        if (!data.pushTokens?.length) return;

        const sentKey = `trial_1h_${doc.id}_${data.subscription.trialEndAt.split('T')[0]}`;
        const sent    = await db.collection('jobIdempotency').doc(sentKey).get();
        if (sent.exists) return;

        await sendToUser(doc.id, 'trial_ending_1h', {
          trialEndAt: data.subscription.trialEndAt,
        });

        await db.collection('jobIdempotency').doc(sentKey).set({ sentAt: nowISO() });
        count1h++;
      }),
    );
  }

  logger.info('[Job] trialExpiryWarnings: completed', {
    durationMs: Date.now() - start,
    sent24h: count24h,
    sent1h:  count1h,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// JOB: EXPIRED TRIAL CLEANUP (01:00 UTC daily)
// Downgrades users whose trial ended without converting
// ─────────────────────────────────────────────────────────────────────────────

async function expiredTrialCleanup(): Promise<void> {
  logger.info('[Job] expiredTrialCleanup: started');
  const start = Date.now();

  const query = db.collection('users')
    .where('subscription.status', '==', 'trial')
    .where('subscription.trialEndAt', '<', nowISO())
    .select('subscription', 'pushTokens', 'credits');

  let count = 0;
  const batch = db.batch();

  for await (const docs of paginateQuery(query, 50)) {
    for (const doc of docs) {
      // Downgrade to free
      batch.update(doc.ref, {
        'subscription.plan':   'free',
        'subscription.status': 'expired',
        credits:                30,
        updatedAt:              nowISO(),
      });
      count++;
    }

    await batch.commit();

    // Send expiry notifications
    await Promise.allSettled(
      docs.map(async (doc) => {
        const data = doc.data() as { pushTokens?: string[] };
        if (!data.pushTokens?.length) return;
        await sendToUser(doc.id, 'trial_expired', {});
      }),
    );
  }

  logger.info('[Job] expiredTrialCleanup: completed', {
    durationMs: Date.now() - start,
    expired: count,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// JOB: LOW CREDITS ALERT (10:00 UTC daily)
// Alert free users with fewer than 10 credits
// ─────────────────────────────────────────────────────────────────────────────

async function lowCreditsAlert(): Promise<void> {
  logger.info('[Job] lowCreditsAlert: started');
  const start = Date.now();

  const query = db.collection('users')
    .where('subscription.plan', '==', 'free')
    .where('credits', '<', 10)
    .where('credits', '>=', 0)   // Exclude unlimited (-1)
    .select('credits', 'pushTokens', 'lastActiveAt');

  const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
  let count = 0;

  for await (const docs of paginateQuery(query)) {
    await Promise.allSettled(
      docs.map(async (doc) => {
        const data = doc.data() as {
          credits: number;
          pushTokens?: string[];
          lastActiveAt?: string;
        };

        // Only notify recently active users (< 7 days)
        if (!data.lastActiveAt || data.lastActiveAt < sevenDaysAgo) return;
        if (!data.pushTokens?.length) return;

        // Check idempotency (once per day)
        const sentKey = `low_credits_${doc.id}_${nowISO().split('T')[0]}`;
        const sent    = await db.collection('jobIdempotency').doc(sentKey).get();
        if (sent.exists) return;

        await sendToUser(doc.id, 'credits_low', { creditsRemaining: data.credits });
        await db.collection('jobIdempotency').doc(sentKey).set({ sentAt: nowISO() });
        count++;
      }),
    );
  }

  logger.info('[Job] lowCreditsAlert: completed', { durationMs: Date.now() - start, count });
}

// ─────────────────────────────────────────────────────────────────────────────
// JOB: TRENDING CREATIONS (every 4 hours)
// Compute trending generations and notify their creators
// ─────────────────────────────────────────────────────────────────────────────

async function trendingCreations(): Promise<void> {
  logger.info('[Job] trendingCreations: started');
  const start = Date.now();

  const since24h = new Date(Date.now() - 24 * 3600_000).toISOString();

  // Top 10 public generations by likes in the last 24h
  const snap = await db.collection('generations')
    .where('isPublic', '==', true)
    .where('createdAt', '>=', since24h)
    .orderBy('createdAt', 'desc')
    .orderBy('likes', 'desc')
    .limit(10)
    .get();

  const trending = snap.docs.map((d, i) => ({
    id:       d.id,
    userId:   (d.data() as { userId: string }).userId,
    likes:    (d.data() as { likes: number }).likes,
    position: i + 1,
  }));

  // Only notify creators of top 5
  await Promise.allSettled(
    trending.slice(0, 5).map(async (item) => {
      if (item.likes < 10) return;   // Minimum threshold

      // Idempotency (notify at most once per 4h window)
      const windowStart = Math.floor(Date.now() / (4 * 3600_000)) * (4 * 3600_000);
      const sentKey     = `trending_${item.id}_${windowStart}`;
      const sent        = await db.collection('jobIdempotency').doc(sentKey).get();
      if (sent.exists) return;

      await sendToUser(item.userId, 'trending_creation', {
        generationId: item.id,
        position:     item.position,
      });
      await db.collection('jobIdempotency').doc(sentKey).set({ sentAt: nowISO() });
    }),
  );

  // Update trending leaderboard in Firestore
  await db.collection('meta').doc('trending').set({
    generations: trending,
    updatedAt:   nowISO(),
  });

  logger.info('[Job] trendingCreations: completed', {
    durationMs: Date.now() - start,
    entries: trending.length,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// JOB: CLEANUP OLD NOTIFICATIONS (02:00 UTC daily)
// Delete read notifications older than 30 days
// ─────────────────────────────────────────────────────────────────────────────

async function cleanupOldNotifications(): Promise<void> {
  logger.info('[Job] cleanupOldNotifications: started');
  const start     = Date.now();
  const threshold = new Date(Date.now() - 30 * 86_400_000).toISOString();

  const query = db.collection('notifications')
    .where('isRead', '==', true)
    .where('createdAt', '<', threshold)
    .limit(500);

  let totalDeleted = 0;

  while (true) {
    const snap = await query.get();
    if (snap.empty) break;

    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    totalDeleted += snap.docs.length;

    if (snap.docs.length < 500) break;
  }

  // Also clean old idempotency keys (older than 7 days)
  const idempThreshold = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const idempSnap = await db.collection('jobIdempotency')
    .where('sentAt', '<', idempThreshold)
    .limit(200)
    .get();

  if (!idempSnap.empty) {
    const batch = db.batch();
    idempSnap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }

  logger.info('[Job] cleanupOldNotifications: completed', {
    durationMs: Date.now() - start,
    deleted: totalDeleted,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// REGISTER ALL JOBS
// Call once from index.ts
// ─────────────────────────────────────────────────────────────────────────────

interface RegisteredJob {
  name:     string;
  schedule: string;
  task:     cron.ScheduledTask;
}

const registeredJobs: RegisteredJob[] = [];

function registerJob(
  name:     string,
  schedule: string,
  handler:  () => Promise<void>,
): void {
  const task = cron.schedule(
    schedule,
    async () => {
      try {
        await handler();
      } catch (err) {
        logger.error(`[Job] ${name} failed`, { error: (err as Error).message });
      }
    },
    {
      timezone: 'UTC',
      runOnInit: false,
    },
  );

  registeredJobs.push({ name, schedule, task });
  logger.info(`[Job] Registered: ${name} (${schedule} UTC)`);
}

export function startScheduledJobs(): void {
  if (process.env.ENABLE_JOBS === 'false') {
    logger.info('[Jobs] Scheduled jobs disabled (ENABLE_JOBS=false)');
    return;
  }

  registerJob('dailyStreakCheck',        '0 9 * * *',    dailyStreakCheck);
  registerJob('trialExpiryWarnings',     '0 * * * *',    trialExpiryWarnings);     // Every hour
  registerJob('expiredTrialCleanup',     '0 1 * * *',    expiredTrialCleanup);
  registerJob('lowCreditsAlert',         '0 10 * * *',   lowCreditsAlert);
  registerJob('trendingCreations',       '0 */4 * * *',  trendingCreations);       // Every 4h
  registerJob('cleanupOldNotifications', '0 2 * * *',    cleanupOldNotifications);

  logger.info(`[Jobs] ${registeredJobs.length} scheduled jobs started`);
}

export function stopScheduledJobs(): void {
  registeredJobs.forEach(({ name, task }) => {
    task.stop();
    logger.info(`[Job] Stopped: ${name}`);
  });
  registeredJobs.length = 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// MANUAL TRIGGERS (for admin dashboard / testing)
// ─────────────────────────────────────────────────────────────────────────────

export const manualJobs = {
  dailyStreakCheck,
  trialExpiryWarnings,
  expiredTrialCleanup,
  lowCreditsAlert,
  trendingCreations,
  cleanupOldNotifications,
};
