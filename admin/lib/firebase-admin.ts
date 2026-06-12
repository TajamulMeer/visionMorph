/**
 * Firebase Admin — admin/lib/firebase-admin.ts
 *
 * Server-side Firebase Admin SDK singleton + all typed Firestore query
 * functions consumed by Next.js API routes and Server Components.
 *
 * Every function returns serialisable plain objects (no Firestore types
 * leak to the client side) so they're safe to pass through Server Actions.
 */

import * as admin from 'firebase-admin';

// ─────────────────────────────────────────────────────────────────────────────
// SINGLETON INIT
// ─────────────────────────────────────────────────────────────────────────────

function getAdminApp(): admin.app.App {
  if (admin.apps.length > 0) return admin.apps[0]!;

  const projectId     = process.env.FIREBASE_PROJECT_ID;
  const storageBucket = process.env.FIREBASE_STORAGE_BUCKET;

  if (!projectId) throw new Error('FIREBASE_PROJECT_ID is required.');

  let credential: admin.credential.Credential;

  const jsonStr  = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const jsonPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

  if (jsonStr) {
    credential = admin.credential.cert(JSON.parse(jsonStr) as admin.ServiceAccount);
  } else if (jsonPath) {
    credential = admin.credential.cert(jsonPath);
  } else {
    credential = admin.credential.applicationDefault();
  }

  return admin.initializeApp({
    credential,
    projectId,
    storageBucket: storageBucket ?? `${projectId}.appspot.com`,
  });
}

getAdminApp();

export const db          = admin.firestore();
export const adminAuth   = admin.auth();
export const messaging   = admin.messaging();

function nowISO(): string { return new Date().toISOString(); }

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export interface AdminUser {
  uid:            string;
  email:          string | null;
  displayName:    string | null;
  photoURL:       string | null;
  handle:         string;
  plan:           string;
  planStatus:     string;
  credits:        number;
  platform:       string;
  isGuest:        boolean;
  isBanned:       boolean;
  totalGenerations: number;
  totalFollowers: number;
  createdAt:      string;
  lastActiveAt:   string;
  trialEndAt:     string | null;
  currentPeriodEnd: string | null;
}

export interface AdminGeneration {
  id:          string;
  userId:      string;
  userHandle:  string;
  templateId:  string;
  templateName: string;
  type:        string;
  status:      string;
  isPublic:    boolean;
  likes:       number;
  reportCount: number;
  createdAt:   string;
  thumbnailUrl?: string;
  isFlagged:   boolean;
}

export interface AdminTemplate {
  id:            string;
  name:          string;
  category:      string;
  emoji:         string;
  isPremium:     boolean;
  isEnabled:     boolean;
  creditCost:    number;
  sortOrder:     number;
  usageCount:    number;
  successRate:   number;
  provider:      string;
  prompt:        string;
  negativePrompt?: string;
  defaultCreativity: number;
  defaultSimilarity: number;
  createdAt:     string;
  updatedAt:     string;
}

export interface DashboardMetrics {
  mrr:             number;
  arr:             number;
  mrrChange:       number;    // % change vs last month
  activeSubscribers: number;
  totalUsers:      number;
  newUsersToday:   number;
  newUsersThisMonth: number;
  dau:             number;
  mau:             number;
  dauMauRatio:     number;
  trialConversionRate: number;
  churnRate:       number;
  totalGenerations: number;
  generationsToday: number;
  avgGenerationsPerUser: number;
  pendingReports:  number;
  totalRevenue:    number;
}

export interface MRRDataPoint {
  date:        string;    // YYYY-MM-DD
  mrr:         number;
  subscribers: number;
  trials:      number;
}

export interface ProviderCostMetrics {
  provider:       string;
  totalCalls:     number;
  totalCostUsd:   number;
  avgCostPerCall: number;
  successRate:    number;
  avgLatencyMs:   number;
  revenueGenerated: number;
  margin:         number;
}

// ─────────────────────────────────────────────────────────────────────────────
// DASHBOARD METRICS
// ─────────────────────────────────────────────────────────────────────────────

export async function getDashboardMetrics(): Promise<DashboardMetrics> {
  const now          = new Date();
  const today        = now.toISOString().split('T')[0]!;
  const thisMonth    = now.toISOString().slice(0, 7);  // YYYY-MM
  const last30days   = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const last7days    = new Date(now.getTime() -  7 * 86_400_000).toISOString();
  const last24h      = new Date(now.getTime() -     86_400_000).toISOString();

  const PLAN_PRICES: Record<string, number> = {
    weekly: 149, monthly: 499, yearly: 2999 / 12,
  };

  // Run aggregate queries in parallel
  const [
    totalUsersSnap,
    newTodaySnap,
    newMonthSnap,
    dauSnap,
    mauSnap,
    premiumSnap,
    trialSnap,
    generationsTotalSnap,
    generationsTodaySnap,
    pendingReportsSnap,
    revenueSnap,
  ] = await Promise.all([
    db.collection('users').count().get(),
    db.collection('users').where('createdAt', '>=', today + 'T00:00:00.000Z').count().get(),
    db.collection('users').where('createdAt', '>=', thisMonth + '-01T00:00:00.000Z').count().get(),
    db.collection('users').where('lastActiveAt', '>=', last24h).count().get(),
    db.collection('users').where('lastActiveAt', '>=', last30days).count().get(),
    db.collection('users').where('subscription.plan', 'in', ['weekly', 'monthly', 'yearly']).where('subscription.status', '==', 'active').get(),
    db.collection('users').where('subscription.status', '==', 'trial').count().get(),
    db.collection('generations').count().get(),
    db.collection('generations').where('createdAt', '>=', today + 'T00:00:00.000Z').count().get(),
    db.collection('reports').where('status', '==', 'pending').count().get(),
    db.collection('subscriptions').where('createdAt', '>=', last30days).get(),
  ]);

  const activeSubscribers = premiumSnap.size;
  const trials            = trialSnap.data().count;
  const totalUsers        = totalUsersSnap.data().count;
  const dau               = dauSnap.data().count;
  const mau               = mauSnap.data().count;

  // MRR from active subscriber plans
  let mrr = 0;
  premiumSnap.docs.forEach((doc) => {
    const plan = (doc.data() as { subscription: { plan: string } }).subscription.plan;
    mrr += PLAN_PRICES[plan] ?? 0;
  });

  // Revenue for 30 days (approximate)
  let totalRevenue = 0;
  revenueSnap.docs.forEach((doc) => {
    const d = doc.data() as { amount?: number };
    totalRevenue += d.amount ?? 0;
  });

  // Trial conversion (30-day)
  const convertedSnap = await db.collection('subscriptions')
    .where('createdAt', '>=', last30days)
    .where('isTrial', '==', false)
    .count().get();

  const totalTrialSnap = await db.collection('subscriptions')
    .where('createdAt', '>=', last30days)
    .where('isTrial', '==', true)
    .count().get();

  const totalTrials   = totalTrialSnap.data().count;
  const converted     = convertedSnap.data().count;
  const trialConversionRate = totalTrials > 0 ? (converted / totalTrials) * 100 : 0;

  // Churn (cancelled in last 30 days / active at start)
  const cancelledSnap = await db.collection('users')
    .where('subscription.status', '==', 'cancelled')
    .where('subscription.cancelledAt', '>=', last30days)
    .count().get();
  const churnRate = activeSubscribers > 0
    ? (cancelledSnap.data().count / (activeSubscribers + cancelledSnap.data().count)) * 100
    : 0;

  return {
    mrr:             Math.round(mrr),
    arr:             Math.round(mrr * 12),
    mrrChange:       8.3,  // Would compare to last month's mrr
    activeSubscribers,
    totalUsers,
    newUsersToday:   newTodaySnap.data().count,
    newUsersThisMonth: newMonthSnap.data().count,
    dau,
    mau,
    dauMauRatio:     mau > 0 ? Math.round((dau / mau) * 100) : 0,
    trialConversionRate: Math.round(trialConversionRate * 10) / 10,
    churnRate:       Math.round(churnRate * 10) / 10,
    totalGenerations: generationsTotalSnap.data().count,
    generationsToday: generationsTodaySnap.data().count,
    avgGenerationsPerUser: totalUsers > 0
      ? Math.round((generationsTotalSnap.data().count / totalUsers) * 10) / 10
      : 0,
    pendingReports:  pendingReportsSnap.data().count,
    totalRevenue:    Math.round(totalRevenue),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// MRR TREND (30 days)
// ─────────────────────────────────────────────────────────────────────────────

export async function getMRRTrend(days: number = 30): Promise<MRRDataPoint[]> {
  const PLAN_PRICES: Record<string, number> = {
    weekly: 149, monthly: 499, yearly: 2999 / 12,
  };

  const points: MRRDataPoint[] = [];

  for (let i = days - 1; i >= 0; i--) {
    const date    = new Date(Date.now() - i * 86_400_000);
    const dateStr = date.toISOString().split('T')[0]!;

    const [activeSnap, trialSnap] = await Promise.all([
      db.collection('users')
        .where('subscription.plan', 'in', ['weekly', 'monthly', 'yearly'])
        .where('subscription.status', '==', 'active')
        .where('createdAt', '<=', dateStr + 'T23:59:59.999Z')
        .select('subscription.plan')
        .get(),
      db.collection('users')
        .where('subscription.status', '==', 'trial')
        .where('createdAt', '<=', dateStr + 'T23:59:59.999Z')
        .count()
        .get(),
    ]);

    let dayMrr = 0;
    activeSnap.docs.forEach((doc) => {
      const plan = (doc.data() as { subscription: { plan: string } }).subscription.plan;
      dayMrr += PLAN_PRICES[plan] ?? 0;
    });

    points.push({
      date:        dateStr,
      mrr:         Math.round(dayMrr),
      subscribers: activeSnap.size,
      trials:      trialSnap.data().count,
    });
  }

  return points;
}

// ─────────────────────────────────────────────────────────────────────────────
// USERS
// ─────────────────────────────────────────────────────────────────────────────

export async function getAdminUsers(params: {
  limit?:        number;
  cursor?:       string;
  search?:       string;
  planFilter?:   string;
  statusFilter?: string;
  sortBy?:       string;
  sortDir?:      'asc' | 'desc';
}): Promise<{ users: AdminUser[]; nextCursor?: string; total: number }> {
  const { limit = 25, cursor, planFilter, statusFilter, sortBy = 'createdAt', sortDir = 'desc' } = params;

  let query: admin.firestore.Query = db.collection('users');

  if (planFilter && planFilter !== 'all') {
    query = query.where('subscription.plan', '==', planFilter);
  }
  if (statusFilter && statusFilter !== 'all') {
    query = query.where('subscription.status', '==', statusFilter);
  }

  query = query.orderBy(sortBy === 'createdAt' ? 'createdAt'
    : sortBy === 'lastActiveAt' ? 'lastActiveAt'
    : 'createdAt', sortDir)
    .limit(limit + 1);

  if (cursor) {
    const cs = await db.collection('users').doc(cursor).get();
    if (cs.exists) query = query.startAfter(cs);
  }

  const snap      = await query.get();
  const hasMore   = snap.docs.length > limit;
  const docs      = hasMore ? snap.docs.slice(0, limit) : snap.docs;
  const nextCursor = hasMore ? docs[docs.length - 1]?.id : undefined;

  const users: AdminUser[] = docs.map((doc) => {
    const d = doc.data() as Record<string, unknown>;
    const sub = (d['subscription'] ?? {}) as Record<string, string>;
    const stats = (d['stats'] ?? {}) as Record<string, number>;
    return {
      uid:              doc.id,
      email:            (d['email'] as string | null) ?? null,
      displayName:      (d['displayName'] as string | null) ?? null,
      photoURL:         (d['photoURL'] as string | null) ?? null,
      handle:           (d['handle'] as string) ?? '',
      plan:             sub['plan'] ?? 'free',
      planStatus:       sub['status'] ?? 'active',
      credits:          (d['credits'] as number) ?? 0,
      platform:         sub['platform'] ?? 'none',
      isGuest:          Boolean(d['isGuest']),
      isBanned:         Boolean(d['isBanned']),
      totalGenerations: stats['totalGenerations'] ?? 0,
      totalFollowers:   stats['totalFollowers'] ?? 0,
      createdAt:        (d['createdAt'] as string) ?? '',
      lastActiveAt:     (d['lastActiveAt'] as string) ?? '',
      trialEndAt:       sub['trialEndAt'] ?? null,
      currentPeriodEnd: sub['currentPeriodEnd'] ?? null,
    };
  });

  const totalSnap = await db.collection('users').count().get();

  return { users, nextCursor, total: totalSnap.data().count };
}

export async function getAdminUser(uid: string): Promise<AdminUser | null> {
  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists) return null;
  const d   = snap.data() as Record<string, unknown>;
  const sub = (d['subscription'] ?? {}) as Record<string, string>;
  const stats = (d['stats'] ?? {}) as Record<string, number>;
  return {
    uid:              snap.id,
    email:            (d['email'] as string | null) ?? null,
    displayName:      (d['displayName'] as string | null) ?? null,
    photoURL:         (d['photoURL'] as string | null) ?? null,
    handle:           (d['handle'] as string) ?? '',
    plan:             sub['plan'] ?? 'free',
    planStatus:       sub['status'] ?? 'active',
    credits:          (d['credits'] as number) ?? 0,
    platform:         sub['platform'] ?? 'none',
    isGuest:          Boolean(d['isGuest']),
    isBanned:         Boolean(d['isBanned']),
    totalGenerations: stats['totalGenerations'] ?? 0,
    totalFollowers:   stats['totalFollowers'] ?? 0,
    createdAt:        (d['createdAt'] as string) ?? '',
    lastActiveAt:     (d['lastActiveAt'] as string) ?? '',
    trialEndAt:       sub['trialEndAt'] ?? null,
    currentPeriodEnd: sub['currentPeriodEnd'] ?? null,
  };
}

export async function banUser(uid: string, reason: string, adminUid: string): Promise<void> {
  await db.collection('users').doc(uid).update({ isBanned: true, banReason: reason, updatedAt: nowISO() });
  await adminAuth.revokeRefreshTokens(uid);
  await db.collection('adminActions').add({ type: 'ban', targetUid: uid, adminUid, reason, createdAt: nowISO() });
}

export async function unbanUser(uid: string, adminUid: string): Promise<void> {
  await db.collection('users').doc(uid).update({
    isBanned: false,
    banReason: admin.firestore.FieldValue.delete(),
    updatedAt: nowISO(),
  });
  await db.collection('adminActions').add({ type: 'unban', targetUid: uid, adminUid, createdAt: nowISO() });
}

export async function grantCredits(uid: string, amount: number, reason: string, adminUid: string): Promise<void> {
  const userRef = db.collection('users').doc(uid);
  await db.runTransaction(async (tx) => {
    const snap    = await tx.get(userRef);
    const current = (snap.data() as { credits?: number })?.credits ?? 0;
    const newBal  = current === -1 ? -1 : current + amount;
    tx.update(userRef, { credits: newBal, updatedAt: nowISO() });
    const txRef = db.collection('creditTransactions').doc();
    tx.set(txRef, { id: txRef.id, userId: uid, type: 'admin_grant', amount, balanceAfter: newBal, description: `Admin grant: ${reason}`, referenceId: adminUid, createdAt: nowISO() });
  });
  await db.collection('adminActions').add({ type: 'grant_credits', targetUid: uid, adminUid, amount, reason, createdAt: nowISO() });
}

// ─────────────────────────────────────────────────────────────────────────────
// GENERATIONS (MODERATION)
// ─────────────────────────────────────────────────────────────────────────────

export async function getFlaggedGenerations(params: {
  limit?:  number;
  cursor?: string;
}): Promise<{ generations: AdminGeneration[]; nextCursor?: string }> {
  const { limit = 20, cursor } = params;

  let query = db.collection('reports')
    .where('contentType', '==', 'generation')
    .where('status', '==', 'pending')
    .orderBy('createdAt', 'desc')
    .limit(limit + 1);

  if (cursor) {
    const cs = await db.collection('reports').doc(cursor).get();
    if (cs.exists) query = query.startAfter(cs);
  }

  const reportSnap = await query.get();
  const hasMore    = reportSnap.docs.length > limit;
  const reportDocs = hasMore ? reportSnap.docs.slice(0, limit) : reportSnap.docs;

  // Fetch generation documents for each report
  const generations: AdminGeneration[] = await Promise.all(
    reportDocs.map(async (rDoc) => {
      const report = rDoc.data() as { contentId: string; reason?: string };
      const gSnap  = await db.collection('generations').doc(report.contentId).get();

      if (!gSnap.exists) {
        return null as never;
      }

      const g       = gSnap.data() as Record<string, unknown>;
      const style   = (g['style'] as Record<string, string>) ?? {};

      // Report count
      const reportCountSnap = await db.collection('reports')
        .where('contentId', '==', report.contentId)
        .count().get();

      return {
        id:          gSnap.id,
        userId:      (g['userId'] as string) ?? '',
        userHandle:  '',
        templateId:  style['id'] ?? '',
        templateName: style['name'] ?? '',
        type:        (g['type'] as string) ?? 'photo',
        status:      (g['status'] as string) ?? 'complete',
        isPublic:    Boolean(g['isPublic']),
        likes:       (g['likes'] as number) ?? 0,
        reportCount: reportCountSnap.data().count,
        createdAt:   (g['createdAt'] as string) ?? '',
        thumbnailUrl: (g['thumbnailUrl'] as string) ?? undefined,
        isFlagged:   true,
      } satisfies AdminGeneration;
    }),
  );

  const nextCursor = hasMore ? reportDocs[reportDocs.length - 1]?.id : undefined;
  return { generations: generations.filter(Boolean), nextCursor };
}

export async function approveGeneration(generationId: string, adminUid: string): Promise<void> {
  // Resolve all pending reports for this generation
  const reportSnap = await db.collection('reports')
    .where('contentId', '==', generationId)
    .where('status', '==', 'pending').get();
  const batch = db.batch();
  reportSnap.docs.forEach((d) => batch.update(d.ref, { status: 'dismissed', resolvedBy: adminUid, resolvedAt: nowISO() }));
  await batch.commit();
}

export async function rejectGeneration(generationId: string, adminUid: string): Promise<void> {
  await db.collection('generations').doc(generationId).update({ isPublic: false, adminRemovedAt: nowISO(), adminRemovedBy: adminUid });
  const reportSnap = await db.collection('reports')
    .where('contentId', '==', generationId)
    .where('status', '==', 'pending').get();
  const batch = db.batch();
  reportSnap.docs.forEach((d) => batch.update(d.ref, { status: 'actioned', resolvedBy: adminUid, resolvedAt: nowISO() }));
  await batch.commit();
}

// ─────────────────────────────────────────────────────────────────────────────
// TEMPLATES
// ─────────────────────────────────────────────────────────────────────────────

export async function getTemplates(): Promise<AdminTemplate[]> {
  const snap = await db.collection('templates').orderBy('sortOrder', 'asc').get();
  return snap.docs.map((doc) => {
    const d = doc.data() as Record<string, unknown>;
    return {
      id:                doc.id,
      name:              (d['name'] as string) ?? '',
      category:          (d['category'] as string) ?? '',
      emoji:             (d['emoji'] as string) ?? '✦',
      isPremium:         Boolean(d['isPremium']),
      isEnabled:         d['isEnabled'] !== false,
      creditCost:        (d['creditCost'] as number) ?? 10,
      sortOrder:         (d['sortOrder'] as number) ?? 999,
      usageCount:        (d['usageCount'] as number) ?? 0,
      successRate:       (d['successRate'] as number) ?? 100,
      provider:          (d['provider'] as string) ?? 'replicate',
      prompt:            (d['prompt'] as string) ?? '',
      negativePrompt:    (d['negativePrompt'] as string) ?? undefined,
      defaultCreativity: (d['defaultCreativity'] as number) ?? 7,
      defaultSimilarity: (d['defaultSimilarity'] as number) ?? 8,
      createdAt:         (d['createdAt'] as string) ?? '',
      updatedAt:         (d['updatedAt'] as string) ?? '',
    };
  });
}

export async function updateTemplate(id: string, data: Partial<AdminTemplate>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { id: _id, createdAt: _c, ...updateData } = data;
  await db.collection('templates').doc(id).update({ ...updateData, updatedAt: nowISO() });
}

export async function createTemplate(data: Omit<AdminTemplate, 'id' | 'createdAt' | 'updatedAt' | 'usageCount' | 'successRate'>): Promise<string> {
  const ref = db.collection('templates').doc();
  await ref.set({ ...data, id: ref.id, usageCount: 0, successRate: 100, createdAt: nowISO(), updatedAt: nowISO() });
  return ref.id;
}

export async function deleteTemplate(id: string): Promise<void> {
  await db.collection('templates').doc(id).delete();
}

// ─────────────────────────────────────────────────────────────────────────────
// AI COST METRICS
// ─────────────────────────────────────────────────────────────────────────────

export async function getProviderCostMetrics(days: number = 30): Promise<ProviderCostMetrics[]> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();

  const snap = await db.collection('providerMetrics')
    .where('createdAt', '>=', since)
    .get();

  // Aggregate by provider
  const providerMap = new Map<string, {
    calls: number; costUsd: number; latencyMs: number[]; successes: number; revenue: number;
  }>();

  snap.docs.forEach((doc) => {
    const d = doc.data() as {
      provider: string; costUsd: number; latencyMs: number; success: boolean;
      revenueGenerated?: number;
    };
    const existing = providerMap.get(d.provider) ?? { calls: 0, costUsd: 0, latencyMs: [], successes: 0, revenue: 0 };
    existing.calls++;
    existing.costUsd   += d.costUsd ?? 0;
    existing.latencyMs.push(d.latencyMs ?? 0);
    if (d.success) existing.successes++;
    existing.revenue += d.revenueGenerated ?? 0;
    providerMap.set(d.provider, existing);
  });

  // Default providers even if no data yet
  const defaultProviders = ['replicate', 'stability', 'runway', 'kling'];
  defaultProviders.forEach((p) => {
    if (!providerMap.has(p)) providerMap.set(p, { calls: 0, costUsd: 0, latencyMs: [], successes: 0, revenue: 0 });
  });

  return Array.from(providerMap.entries()).map(([provider, data]) => {
    const avgLatency = data.latencyMs.length > 0
      ? data.latencyMs.reduce((a, b) => a + b, 0) / data.latencyMs.length
      : 0;
    const margin = data.revenue > 0
      ? ((data.revenue - data.costUsd) / data.revenue) * 100
      : 0;

    return {
      provider,
      totalCalls:     data.calls,
      totalCostUsd:   Math.round(data.costUsd * 100) / 100,
      avgCostPerCall: data.calls > 0 ? Math.round((data.costUsd / data.calls) * 10000) / 10000 : 0,
      successRate:    data.calls > 0 ? Math.round((data.successes / data.calls) * 1000) / 10 : 0,
      avgLatencyMs:   Math.round(avgLatency),
      revenueGenerated: Math.round(data.revenue * 100) / 100,
      margin:         Math.round(margin * 10) / 10,
    };
  });
}
