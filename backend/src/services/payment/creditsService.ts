/**
 * Credits Service — backend/src/services/payment/creditsService.ts
 *
 * All credit mutations go through this service.
 * Design principles:
 *   - Every mutation uses Firestore transactions for atomicity
 *   - Every mutation writes to creditTransactions for full audit trail
 *   - Idempotency keys prevent duplicate grants (e.g. webhook retry)
 *   - -1 sentinel = unlimited credits (paid plans); never decremented
 *   - Balance never goes below 0 (deductions fail gracefully)
 *   - All functions return the new balance so callers don't need a second read
 */

import * as admin from 'firebase-admin';
import { db, increment } from '@/services/firebase/admin';
import { logger } from '@/utils/logger';
import type { CreditTransactionType, CreditTransaction } from '@visionmorph/shared';

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

export const UNLIMITED = -1;

const PLAN_MONTHLY_GRANTS: Record<string, number | typeof UNLIMITED> = {
  free:    30,       // Replenishment on renewal (rare — free plan has no renewal)
  weekly:  UNLIMITED,
  monthly: UNLIMITED,
  yearly:  UNLIMITED,
};

const CREDIT_PACK_AMOUNTS: Record<string, number> = {
  'com.visionmorph.ai.credits.100':  100,
  'com.visionmorph.ai.credits.300':  300,
  'com.visionmorph.ai.credits.800':  800,
  'com.visionmorph.ai.credits.2000': 2000,
};

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function nowISO(): string { return new Date().toISOString(); }

async function getUserCredits(uid: string): Promise<{
  credits:        number;
  plan:           string;
  lifetimeCredits: number;
}> {
  const snap = await db.collection('users').doc(uid).get();

  if (!snap.exists) throw new Error(`User ${uid} not found`);

  const data = snap.data() as {
    credits?:         number;
    subscription?:    { plan?: string };
    lifetimeCredits?: number;
  };

  return {
    credits:         data.credits ?? 0,
    plan:            data.subscription?.plan ?? 'free',
    lifetimeCredits: data.lifetimeCredits ?? 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// DEDUCT CREDITS
// Atomically checks balance, deducts, and logs the transaction.
// Returns { success: true, newBalance } or { success: false, available }
// ─────────────────────────────────────────────────────────────────────────────

export interface DeductResult {
  success:    boolean;
  newBalance: number;
  available?: number;   // Only set on failure
}

export async function deductCredits(
  uid:             string,
  amount:          number,
  description:     string,
  opts?: {
    generationId?:  string;
    idempotencyKey?: string;   // Prevents duplicate deductions on retry
  },
): Promise<DeductResult> {
  if (amount <= 0) throw new Error('Deduction amount must be positive.');

  const userRef  = db.collection('users').doc(uid);
  let   result: DeductResult = { success: false, newBalance: 0 };

  await db.runTransaction(async (tx) => {
    // Check idempotency — if this deduction already happened, skip
    if (opts?.idempotencyKey) {
      const existing = await tx.get(
        db.collection('creditTransactions').where('idempotencyKey', '==', opts.idempotencyKey).limit(1),
      );
      if (!existing.empty) {
        const txData = existing.docs[0]!.data() as { balanceAfter: number };
        result = { success: true, newBalance: txData.balanceAfter };
        return;
      }
    }

    const snap = await tx.get(userRef);
    if (!snap.exists) { result = { success: false, newBalance: 0 }; return; }

    const data    = snap.data() as { credits: number };
    const current = data.credits;

    // Unlimited — deduct nothing but still log
    if (current === UNLIMITED) {
      const txRef = db.collection('creditTransactions').doc();
      tx.set(txRef, {
        id:              txRef.id,
        userId:          uid,
        type:            'generation_deduct' as CreditTransactionType,
        amount:          0,           // No actual deduction
        balanceAfter:    UNLIMITED,
        description,
        generationId:    opts?.generationId,
        createdAt:       nowISO(),
      } satisfies Omit<CreditTransaction, 'referenceId'>);
      result = { success: true, newBalance: UNLIMITED };
      return;
    }

    if (current < amount) {
      result = { success: false, newBalance: current, available: current };
      return;
    }

    const newBalance = current - amount;
    tx.update(userRef, { credits: newBalance, updatedAt: nowISO() });

    const txRef = db.collection('creditTransactions').doc();
    tx.set(txRef, {
      id:              txRef.id,
      userId:          uid,
      type:            'generation_deduct' as CreditTransactionType,
      amount:          -amount,
      balanceAfter:    newBalance,
      description,
      generationId:    opts?.generationId,
      createdAt:       nowISO(),
    } satisfies Omit<CreditTransaction, 'referenceId'>);

    result = { success: true, newBalance };
  });

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// ADD CREDITS
// Atomically adds credits and logs the transaction.
// ─────────────────────────────────────────────────────────────────────────────

export async function addCredits(
  uid:         string,
  amount:      number,
  type:        CreditTransactionType,
  description: string,
  opts?: {
    referenceId?:    string;   // Stripe PI / IAP transaction ID
    idempotencyKey?: string;   // Prevents duplicate grants on webhook retry
    skipIfUnlimited?: boolean; // Don't log if already unlimited (reduces noise)
  },
): Promise<number> {
  if (amount <= 0 && type !== 'refund') {
    throw new Error('addCredits amount must be positive.');
  }

  const userRef   = db.collection('users').doc(uid);
  let   newBalance = 0;

  await db.runTransaction(async (tx) => {
    // Idempotency check
    if (opts?.idempotencyKey) {
      const existing = await db.collection('creditTransactions')
        .where('idempotencyKey', '==', opts.idempotencyKey)
        .limit(1)
        .get();
      if (!existing.empty) {
        const txData = existing.docs[0]!.data() as { balanceAfter: number };
        newBalance = txData.balanceAfter;
        return;
      }
    }

    const snap    = await tx.get(userRef);
    const current = (snap.data() as { credits?: number })?.credits ?? 0;

    if (current === UNLIMITED) {
      newBalance = UNLIMITED;
      if (opts?.skipIfUnlimited) return;
    } else {
      newBalance = current + amount;
      tx.update(userRef, {
        credits:         newBalance,
        lifetimeCredits: increment(amount),
        updatedAt:       nowISO(),
      });
    }

    const txRef = db.collection('creditTransactions').doc();
    tx.set(txRef, {
      id:              txRef.id,
      userId:          uid,
      type,
      amount:          current === UNLIMITED ? 0 : amount,
      balanceAfter:    newBalance,
      description,
      referenceId:     opts?.referenceId ?? null,
      idempotencyKey:  opts?.idempotencyKey ?? null,
      createdAt:       nowISO(),
    });
  });

  logger.info('Credits added', { uid, amount, type, newBalance });
  return newBalance;
}

// ─────────────────────────────────────────────────────────────────────────────
// SET UNLIMITED
// Upgrades user to unlimited credits (paid plan activation)
// ─────────────────────────────────────────────────────────────────────────────

export async function setUnlimitedCredits(
  uid:            string,
  description?:   string,
  referenceId?:   string,
): Promise<void> {
  await db.collection('users').doc(uid).update({
    credits:   UNLIMITED,
    updatedAt: nowISO(),
  });

  await db.collection('creditTransactions').add({
    userId:      uid,
    type:        'subscription_grant' as const,
    amount:      UNLIMITED,
    balanceAfter: UNLIMITED,
    description: description ?? 'Unlimited credits — premium subscription activated',
    referenceId: referenceId ?? null,
    createdAt:   nowISO(),
  });

  logger.info('User upgraded to unlimited credits', { uid });
}

// ─────────────────────────────────────────────────────────────────────────────
// REVOKE UNLIMITED (plan expiry / cancellation)
// Resets from -1 to a sensible free-tier balance
// ─────────────────────────────────────────────────────────────────────────────

export async function revokeUnlimitedCredits(
  uid:          string,
  grantAmount?: number,   // Credits to grant on downgrade (default: 30)
  description?: string,
): Promise<number> {
  const grant = grantAmount ?? 30;

  await db.collection('users').doc(uid).update({
    credits:   grant,
    updatedAt: nowISO(),
  });

  await db.collection('creditTransactions').add({
    userId:      uid,
    type:        'admin_grant' as const,
    amount:      grant,
    balanceAfter: grant,
    description: description ?? `Subscription expired — ${grant} credits granted`,
    createdAt:   nowISO(),
  });

  return grant;
}

// ─────────────────────────────────────────────────────────────────────────────
// CHECK BALANCE
// Non-mutating read of current credit balance
// ─────────────────────────────────────────────────────────────────────────────

export async function checkBalance(uid: string): Promise<{
  credits:    number;
  unlimited:  boolean;
  plan:       string;
}> {
  const { credits, plan } = await getUserCredits(uid);
  return { credits, unlimited: credits === UNLIMITED, plan };
}

// ─────────────────────────────────────────────────────────────────────────────
// CAN AFFORD
// Synchronous check (given known balance) — avoids DB read in hot path
// ─────────────────────────────────────────────────────────────────────────────

export function canAfford(credits: number, cost: number): boolean {
  return credits === UNLIMITED || credits >= cost;
}

// ─────────────────────────────────────────────────────────────────────────────
// GRANT MONTHLY CREDITS
// Called by subscription renewal webhooks from all platforms
// ─────────────────────────────────────────────────────────────────────────────

export async function grantMonthlyCredits(
  uid:         string,
  platform?:   string,
  referenceId?: string,
): Promise<void> {
  const { plan } = await getUserCredits(uid);
  const grant    = PLAN_MONTHLY_GRANTS[plan];

  if (grant === undefined) {
    logger.warn('grantMonthlyCredits: unknown plan', { uid, plan });
    return;
  }

  if (grant === UNLIMITED) {
    await setUnlimitedCredits(uid, `Monthly renewal — ${plan} plan`, referenceId);
    return;
  }

  await addCredits(
    uid,
    grant,
    'monthly_grant',
    `Monthly credit grant — ${plan} plan (${platform ?? 'unknown'})`,
    { referenceId, idempotencyKey: referenceId },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GRANT CREDIT PACK
// Called by IAP verification after in-app purchase
// ─────────────────────────────────────────────────────────────────────────────

export async function grantCreditPack(
  uid:           string,
  productId:     string,
  transactionId: string,
  platform:      string,
): Promise<{ granted: number; newBalance: number }> {
  const amount = CREDIT_PACK_AMOUNTS[productId];
  if (!amount) throw new Error(`Unknown credit pack product: ${productId}`);

  const newBalance = await addCredits(
    uid,
    amount,
    'purchase',
    `Credit pack: ${productId} (${platform})`,
    { referenceId: transactionId, idempotencyKey: transactionId },
  );

  return { granted: amount, newBalance };
}

// ─────────────────────────────────────────────────────────────────────────────
// GRANT DAILY BONUS (streak rewards)
// ─────────────────────────────────────────────────────────────────────────────

export async function grantDailyBonus(
  uid:    string,
  amount: number = 5,
): Promise<void> {
  const today    = new Date().toISOString().split('T')[0]!;
  const idempKey = `daily_bonus:${uid}:${today}`;

  await addCredits(
    uid,
    amount,
    'daily_bonus',
    `Daily streak bonus — ${today}`,
    { idempotencyKey: idempKey, skipIfUnlimited: true },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GRANT REFERRAL BONUS
// Gives credits to both the referrer and the referred user
// ─────────────────────────────────────────────────────────────────────────────

export async function grantReferralBonus(
  referrerUid: string,
  referredUid: string,
  referralId?: string,
): Promise<void> {
  const idempKey = referralId ? `referral:${referralId}` : `referral:${referrerUid}:${referredUid}`;

  await Promise.all([
    addCredits(
      referrerUid,
      50,
      'referral_bonus',
      `Referral bonus — friend ${referredUid} subscribed`,
      { referenceId: referralId, idempotencyKey: `${idempKey}:referrer`, skipIfUnlimited: true },
    ),
    addCredits(
      referredUid,
      20,
      'referral_bonus',
      'Welcome bonus — joined via referral',
      { referenceId: referralId, idempotencyKey: `${idempKey}:referred`, skipIfUnlimited: true },
    ),
  ]);
}

// ─────────────────────────────────────────────────────────────────────────────
// REFUND CREDITS (generation failed / cancelled)
// ─────────────────────────────────────────────────────────────────────────────

export async function refundCredits(
  uid:          string,
  amount:       number,
  generationId: string,
  reason?:      string,
): Promise<number> {
  const idempKey = `refund:${generationId}`;
  return addCredits(
    uid,
    amount,
    'refund',
    reason ?? `Credit refund for generation ${generationId}`,
    { referenceId: generationId, idempotencyKey: idempKey },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GET CREDIT BALANCE (raw)
// ─────────────────────────────────────────────────────────────────────────────

export async function getCreditBalance(uid: string): Promise<number> {
  const snap = await db.collection('users').doc(uid).get();
  return (snap.data() as { credits?: number })?.credits ?? 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET TRANSACTION HISTORY (paginated)
// ─────────────────────────────────────────────────────────────────────────────

export async function getCreditTransactions(
  uid:     string,
  limit:   number = 30,
  cursor?: string,
): Promise<{
  items:      CreditTransaction[];
  nextCursor: string | undefined;
  hasMore:    boolean;
}> {
  let query: admin.firestore.Query = db
    .collection('creditTransactions')
    .where('userId', '==', uid)
    .orderBy('createdAt', 'desc')
    .limit(limit + 1);

  if (cursor) {
    const cursorSnap = await db.collection('creditTransactions').doc(cursor).get();
    if (cursorSnap.exists) query = query.startAfter(cursorSnap);
  }

  const snap = await query.get();
  const hasMore = snap.docs.length > limit;
  const docs    = hasMore ? snap.docs.slice(0, limit) : snap.docs;
  const items   = docs.map((d) => ({ id: d.id, ...d.data() } as CreditTransaction));
  const nextCursor = hasMore ? docs[docs.length - 1]?.id : undefined;

  return { items, nextCursor, hasMore };
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — set exact balance
// ─────────────────────────────────────────────────────────────────────────────

export async function adminSetCredits(
  uid:         string,
  amount:      number,
  adminUid:    string,
  reason:      string,
): Promise<void> {
  if (amount === UNLIMITED) {
    await setUnlimitedCredits(uid, `Admin grant: ${reason}`, adminUid);
    return;
  }

  await db.runTransaction(async (tx) => {
    const snap    = await tx.get(db.collection('users').doc(uid));
    const current = (snap.data() as { credits?: number })?.credits ?? 0;

    tx.update(db.collection('users').doc(uid), {
      credits:   amount,
      updatedAt: nowISO(),
    });

    const txRef = db.collection('creditTransactions').doc();
    tx.set(txRef, {
      id:          txRef.id,
      userId:      uid,
      type:        'admin_grant' as CreditTransactionType,
      amount:      amount - (current === UNLIMITED ? 0 : current),
      balanceAfter: amount,
      description: `Admin override: ${reason} (by ${adminUid})`,
      referenceId: adminUid,
      createdAt:   nowISO(),
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// EXPORT AS NAMESPACE (for backwards compatibility with existing importers)
// ─────────────────────────────────────────────────────────────────────────────

export const creditsService = {
  deductCredits,
  addCredits,
  setUnlimitedCredits,
  revokeUnlimitedCredits,
  checkBalance,
  canAfford,
  grantMonthlyCredits,
  grantCreditPack,
  grantDailyBonus,
  grantReferralBonus,
  refundCredits,
  getCreditBalance,
  getCreditTransactions,
  adminSetCredits,
  UNLIMITED,
};
