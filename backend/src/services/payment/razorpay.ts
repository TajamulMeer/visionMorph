/**
 * Razorpay Payment Service — backend/src/services/payment/razorpay.ts
 *
 * Complete Razorpay integration for INR subscription billing.
 * Supports UPI, Netbanking, Cards, PhonePe, GPay via Razorpay checkout.
 *
 * Client-facing operations:
 *   createRazorpayPlan          — idempotent plan creation in Razorpay dashboard
 *   createRazorpaySubscription  — creates a subscription for checkout
 *   createTrialSubscription     — ₹10 trial mandate
 *   verifyPaymentSignature      — HMAC-SHA256 verification for order payments
 *   verifySubscriptionSignature — HMAC-SHA256 for subscription payments
 *   getSubscriptionStatus       — live subscription state
 *   cancelRazorpaySubscription  — cancel immediately or at cycle end
 *
 * Webhook events handled:
 *   subscription.activated    — user completes first payment
 *   subscription.charged      — successful renewal
 *   subscription.halted       — payment failure; max retries exceeded
 *   subscription.cancelled    — user or admin cancellation
 *   subscription.completed    — subscription ran its full course
 *   subscription.pending      — awaiting first payment
 *   payment.failed            — individual payment attempt failure
 *
 * Webhook signature verification uses HMAC-SHA256 over the raw body
 * with the RAZORPAY_WEBHOOK_SECRET.
 */

import Razorpay from 'razorpay';
import crypto from 'crypto';
import { db } from '@/services/firebase/admin';
import { creditsService } from './creditsService';
import { logger, logPayment } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';
import type { PlanId } from '@visionmorph/shared';

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT SINGLETON
// ─────────────────────────────────────────────────────────────────────────────

function createRazorpayClient(): Razorpay {
  const keyId     = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set.');
  }

  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

let _rzp: Razorpay | null = null;
function getRzp(): Razorpay {
  if (!_rzp) _rzp = createRazorpayClient();
  return _rzp;
}

// ─────────────────────────────────────────────────────────────────────────────
// PLAN CONFIGURATION
// ─────────────────────────────────────────────────────────────────────────────

interface RazorpayPlanConfig {
  planId:      string;      // Razorpay plan_xxx ID
  amount:      number;      // In paise
  interval:    number;      // 1
  period:      'weekly' | 'monthly' | 'yearly';
  name:        string;
}

function getPlanConfigs(): Partial<Record<PlanId, RazorpayPlanConfig>> {
  return {
    weekly: {
      planId:   process.env.RAZORPAY_WEEKLY_PLAN_ID  ?? '',
      amount:   14900,
      interval: 1,
      period:   'weekly',
      name:     'VisionMorph AI Weekly Premium',
    },
    monthly: {
      planId:   process.env.RAZORPAY_MONTHLY_PLAN_ID ?? '',
      amount:   49900,
      interval: 1,
      period:   'monthly',
      name:     'VisionMorph AI Monthly Premium',
    },
    yearly: {
      planId:   process.env.RAZORPAY_YEARLY_PLAN_ID  ?? '',
      amount:   299900,
      interval: 1,
      period:   'yearly',
      name:     'VisionMorph AI Yearly Ultra',
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function nowISO(): string { return new Date().toISOString(); }

function hmacSha256(data: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

async function uidFromSubscriptionId(razorpaySubId: string): Promise<string | null> {
  // Try Firestore lookup by subscription ID
  const snap = await db.collection('users')
    .where('subscription.razorpaySubscriptionId', '==', razorpaySubId)
    .limit(1)
    .get();

  if (!snap.empty) return snap.docs[0]!.id;
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE PLAN (idempotent — returns existing if already created)
// Call once during backend setup; plan IDs stored in env vars.
// ─────────────────────────────────────────────────────────────────────────────

export interface CreatePlanResult {
  id:       string;
  interval: number;
  period:   string;
  item: {
    amount:   number;
    currency: string;
    name:     string;
  };
}

export async function createRazorpayPlan(planId: PlanId): Promise<CreatePlanResult> {
  const config = getPlanConfigs()[planId];
  if (!config) throw new AppError('VALIDATION_ERROR', `Invalid plan: ${planId}`, 400);

  const rzp = getRzp();

  // Check if plan already exists
  if (config.planId) {
    try {
      const existing = await rzp.plans.fetch(config.planId);
      return existing as CreatePlanResult;
    } catch {
      // Plan not found — create a new one
    }
  }

  const plan = await rzp.plans.create({
    period:   config.period,
    interval: config.interval,
    item: {
      name:     config.name,
      amount:   config.amount,
      currency: 'INR',
    },
    notes: { planKey: planId, app: 'visionmorph-ai' },
  });

  logger.info('Razorpay plan created', { planId, rzpPlanId: plan.id });
  return plan as CreatePlanResult;
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE SUBSCRIPTION
// ─────────────────────────────────────────────────────────────────────────────

export interface RazorpaySubscriptionResult {
  subscriptionId: string;
  keyId:          string;
  amount:         number;
  currency:       string;
  planName:       string;
}

export async function createRazorpaySubscription(
  uid:    string,
  planId: PlanId,
): Promise<RazorpaySubscriptionResult> {
  const config = getPlanConfigs()[planId];
  if (!config?.planId) {
    throw new AppError('VALIDATION_ERROR', `No Razorpay plan configured for: ${planId}`, 400);
  }

  const rzp = getRzp();

  // Get user email for prefill
  const userSnap = await db.collection('users').doc(uid).get();
  const userData = userSnap.data() as { email?: string; displayName?: string };

  const subscription = await rzp.subscriptions.create({
    plan_id:           config.planId,
    total_count:       12,       // 12 billing cycles
    quantity:          1,
    customer_notify:   1,
    notes:             { uid, app: 'visionmorph-ai' },
    notify_info: {
      notify_phone: '',
      notify_email: userData.email ?? '',
    },
  });

  // Store pending subscription ID in Firestore
  await db.collection('users').doc(uid).update({
    'subscription.razorpaySubscriptionId': subscription.id,
    'subscription.pendingPlanId':          planId,
    updatedAt:                              nowISO(),
  });

  logger.info('Razorpay subscription created', { uid, subscriptionId: subscription.id, planId });

  return {
    subscriptionId: subscription.id,
    keyId:          process.env.RAZORPAY_KEY_ID ?? '',
    amount:         config.amount,
    currency:       'INR',
    planName:       config.name,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE TRIAL SUBSCRIPTION (₹10 mandate)
// ─────────────────────────────────────────────────────────────────────────────

export interface RazorpayTrialResult extends RazorpaySubscriptionResult {
  trialEndAt: string;
}

export async function createTrialSubscription(uid: string): Promise<RazorpayTrialResult> {
  const config = getPlanConfigs().monthly;
  if (!config?.planId) {
    throw new AppError('INTERNAL_ERROR', 'Monthly plan not configured for Razorpay.', 500);
  }

  const rzp      = getRzp();
  const trialEnd = new Date();
  trialEnd.setDate(trialEnd.getDate() + 3);

  const subscription = await rzp.subscriptions.create({
    plan_id:         config.planId,
    total_count:     12,
    quantity:        1,
    customer_notify: 1,
    start_at:        Math.floor(trialEnd.getTime() / 1000),  // First charge after trial
    notes:           { uid, type: 'trial', app: 'visionmorph-ai' },
  });

  await db.collection('users').doc(uid).update({
    'subscription.razorpaySubscriptionId': subscription.id,
    'subscription.pendingPlanId':          'monthly',
    updatedAt:                              nowISO(),
  });

  return {
    subscriptionId: subscription.id,
    keyId:          process.env.RAZORPAY_KEY_ID ?? '',
    amount:         1000,                 // ₹10 in paise
    currency:       'INR',
    planName:       'VisionMorph AI — 3-Day Free Trial',
    trialEndAt:     trialEnd.toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFY PAYMENT SIGNATURE (for one-time orders)
// Body: payment_id|order_id
// ─────────────────────────────────────────────────────────────────────────────

export function verifyPaymentSignature(params: {
  razorpay_order_id:   string;
  razorpay_payment_id: string;
  razorpay_signature:  string;
}): boolean {
  const secret    = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) throw new Error('RAZORPAY_KEY_SECRET not configured.');

  const body      = `${params.razorpay_order_id}|${params.razorpay_payment_id}`;
  const generated = hmacSha256(body, secret);
  return crypto.timingSafeEqual(
    Buffer.from(generated),
    Buffer.from(params.razorpay_signature),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFY SUBSCRIPTION SIGNATURE
// Body: payment_id|subscription_id
// ─────────────────────────────────────────────────────────────────────────────

export function verifySubscriptionSignature(params: {
  razorpay_payment_id:      string;
  razorpay_subscription_id: string;
  razorpay_signature:       string;
}): boolean {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) throw new Error('RAZORPAY_KEY_SECRET not configured.');

  const body      = `${params.razorpay_payment_id}|${params.razorpay_subscription_id}`;
  const generated = hmacSha256(body, secret);
  return crypto.timingSafeEqual(
    Buffer.from(generated),
    Buffer.from(params.razorpay_signature),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFY WEBHOOK SIGNATURE
// Razorpay signs the raw body with RAZORPAY_WEBHOOK_SECRET
// ─────────────────────────────────────────────────────────────────────────────

export function verifyWebhookSignature(
  rawBody:   string | Buffer,
  signature: string,
): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) throw new Error('RAZORPAY_WEBHOOK_SECRET not configured.');

  const body      = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const generated = hmacSha256(body, secret);

  return crypto.timingSafeEqual(
    Buffer.from(generated, 'hex'),
    Buffer.from(signature, 'hex'),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GET SUBSCRIPTION STATUS (live from Razorpay)
// ─────────────────────────────────────────────────────────────────────────────

export async function getSubscriptionStatus(subscriptionId: string): Promise<{
  status:           string;
  currentStart:     string;
  currentEnd:       string;
  chargeAt:         string;
  remainingCount:   number;
  paidCount:        number;
}> {
  const rzp = getRzp();
  const sub  = await rzp.subscriptions.fetch(subscriptionId);

  return {
    status:         String(sub.status),
    currentStart:   new Date((sub.current_start as unknown as number) * 1000).toISOString(),
    currentEnd:     new Date((sub.current_end   as unknown as number) * 1000).toISOString(),
    chargeAt:       new Date((sub.charge_at     as unknown as number) * 1000).toISOString(),
    remainingCount: sub.remaining_count as unknown as number,
    paidCount:      sub.paid_count     as unknown as number,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// CANCEL SUBSCRIPTION
// ─────────────────────────────────────────────────────────────────────────────

export async function cancelRazorpaySubscription(
  uid:             string,
  cancelAtCycleEnd: boolean = true,
): Promise<void> {
  const userSnap = await db.collection('users').doc(uid).get();
  const subId    = (userSnap.data() as { subscription?: { razorpaySubscriptionId?: string } })
    ?.subscription?.razorpaySubscriptionId;

  if (!subId) throw new AppError('NOT_FOUND', 'No Razorpay subscription found.', 404);

  const rzp = getRzp();
  await rzp.subscriptions.cancel(subId, cancelAtCycleEnd);

  await db.collection('users').doc(uid).update({
    'subscription.status':      'cancelled',
    'subscription.cancelledAt': nowISO(),
    updatedAt:                   nowISO(),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// WEBHOOK EVENT ROUTER
// ─────────────────────────────────────────────────────────────────────────────

export interface RazorpayWebhookEvent {
  entity:    string;
  account_id: string;
  event:     string;
  contains:  string[];
  payload:   {
    subscription?: { entity: RazorpaySubscriptionEntity };
    payment?:      { entity: RazorpayPaymentEntity };
  };
  created_at: number;
}

interface RazorpaySubscriptionEntity {
  id:             string;
  plan_id:        string;
  status:         string;
  current_start?: number;
  current_end?:   number;
  charge_at?:     number;
  notes:          Record<string, string>;
  paid_count:     number;
}

interface RazorpayPaymentEntity {
  id:              string;
  amount:          number;
  currency:        string;
  subscription_id?: string;
  status:          string;
  error_code?:     string;
  error_description?: string;
}

export async function handleRazorpayWebhook(event: RazorpayWebhookEvent): Promise<void> {
  // Idempotency — use account_id + created_at as compound key
  const idempotencyKey = `rzp:${event.account_id}:${event.event}:${event.created_at}`;
  const eventRef       = db.collection('razorpayWebhookEvents').doc(idempotencyKey);
  const existing       = await eventRef.get();

  if (existing.exists) {
    logger.debug('Razorpay webhook already processed', { event: event.event, key: idempotencyKey });
    return;
  }

  await eventRef.set({ event: event.event, processedAt: nowISO(), status: 'processing' });

  try {
    switch (event.event) {
      case 'subscription.activated':
        await handleSubscriptionActivated(event.payload.subscription!.entity);
        break;

      case 'subscription.charged':
        await handleSubscriptionCharged(
          event.payload.subscription!.entity,
          event.payload.payment!.entity,
        );
        break;

      case 'subscription.halted':
        await handleSubscriptionHalted(event.payload.subscription!.entity);
        break;

      case 'subscription.cancelled':
        await handleSubscriptionCancelled(event.payload.subscription!.entity);
        break;

      case 'subscription.completed':
        await handleSubscriptionCompleted(event.payload.subscription!.entity);
        break;

      case 'subscription.pending':
        await handleSubscriptionPending(event.payload.subscription!.entity);
        break;

      case 'payment.failed':
        await handlePaymentFailed(event.payload.payment!.entity);
        break;

      default:
        logger.debug('Unhandled Razorpay event', { event: event.event });
    }

    await eventRef.update({ status: 'processed' });
  } catch (err) {
    await eventRef.update({ status: 'failed', error: (err as Error).message });
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION.ACTIVATED
// First payment collected — subscription is now live
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSubscriptionActivated(
  sub: RazorpaySubscriptionEntity,
): Promise<void> {
  const uid = sub.notes['uid'];
  if (!uid) { logger.warn('subscription.activated: no uid in notes', { subId: sub.id }); return; }

  const planId    = await _planFromRazorpayPlanId(sub.plan_id);
  const periodEnd = sub.current_end
    ? new Date(sub.current_end * 1000).toISOString()
    : new Date(Date.now() + 30 * 86_400_000).toISOString();

  await db.collection('users').doc(uid).update({
    'subscription.plan':                   planId,
    'subscription.status':                 'active',
    'subscription.platform':               'razorpay',
    'subscription.razorpaySubscriptionId': sub.id,
    'subscription.currentPeriodEnd':       periodEnd,
    'subscription.cancelledAt':            null,
    updatedAt:                              nowISO(),
  });

  await creditsService.setUnlimitedCredits(uid, `${planId} subscription activated (Razorpay)`, sub.id);

  // Log to subscriptions collection
  await db.collection('subscriptions').add({
    userId:               uid,
    plan:                 planId,
    status:               'active',
    platform:             'razorpay',
    razorpaySubscriptionId: sub.id,
    currentPeriodEnd:     periodEnd,
    amount:               _amountFromPlan(planId),
    currency:             'INR',
    isTrial:              sub.notes['type'] === 'trial',
    autoRenew:            true,
    createdAt:            nowISO(),
    updatedAt:            nowISO(),
  });

  logPayment('subscription_activated', { userId: uid, platform: 'razorpay', planId });
  logger.info('Razorpay subscription activated', { uid, subId: sub.id, planId });
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION.CHARGED
// Successful renewal — update period end and grant credits
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSubscriptionCharged(
  sub:     RazorpaySubscriptionEntity,
  payment: RazorpayPaymentEntity,
): Promise<void> {
  const uid = sub.notes['uid'] ?? await uidFromSubscriptionId(sub.id);
  if (!uid) return;

  const periodEnd = sub.current_end
    ? new Date(sub.current_end * 1000).toISOString()
    : new Date(Date.now() + 30 * 86_400_000).toISOString();

  await db.collection('users').doc(uid).update({
    'subscription.status':           'active',
    'subscription.currentPeriodEnd': periodEnd,
    updatedAt:                        nowISO(),
  });

  // Grant monthly credits (idempotent via payment ID)
  await creditsService.grantMonthlyCredits(uid, 'razorpay', payment.id);

  // Record in purchase history
  await db.collection('purchaseHistory').add({
    userId:          uid,
    type:            'subscription',
    platform:        'razorpay',
    amount:          payment.amount / 100,
    currency:        payment.currency.toUpperCase(),
    razorpayPaymentId: payment.id,
    subscriptionId:  sub.id,
    createdAt:       nowISO(),
  });

  logPayment('subscription_activated', {
    userId:  uid,
    platform: 'razorpay',
    amount:  payment.amount / 100,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION.HALTED
// Max payment retries exhausted — access suspended
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSubscriptionHalted(
  sub: RazorpaySubscriptionEntity,
): Promise<void> {
  const uid = sub.notes['uid'] ?? await uidFromSubscriptionId(sub.id);
  if (!uid) return;

  await db.collection('users').doc(uid).update({
    'subscription.status': 'paused',
    updatedAt:              nowISO(),
  });

  await db.collection('notifications').add({
    userId:   uid,
    type:     'subscription_failed',
    title:    '⛔ Subscription halted',
    body:     'Your subscription has been paused due to repeated payment failures. Please update your payment method to restore access.',
    deepLink: '/paywall',
    data:     { subscriptionId: sub.id, type: 'subscription_halted' },
    isRead:   false,
    createdAt: nowISO(),
  });

  logPayment('payment_failed', { userId: uid, platform: 'razorpay' });
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION.CANCELLED
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSubscriptionCancelled(
  sub: RazorpaySubscriptionEntity,
): Promise<void> {
  const uid = sub.notes['uid'] ?? await uidFromSubscriptionId(sub.id);
  if (!uid) return;

  await db.collection('users').doc(uid).update({
    'subscription.status':      'cancelled',
    'subscription.cancelledAt': nowISO(),
    updatedAt:                   nowISO(),
  });

  logger.info('Razorpay subscription cancelled', { uid, subId: sub.id });
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION.COMPLETED (all billing cycles exhausted)
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSubscriptionCompleted(
  sub: RazorpaySubscriptionEntity,
): Promise<void> {
  const uid = sub.notes['uid'] ?? await uidFromSubscriptionId(sub.id);
  if (!uid) return;

  await db.collection('users').doc(uid).update({
    'subscription.plan':   'free',
    'subscription.status': 'expired',
    updatedAt:              nowISO(),
  });

  await creditsService.revokeUnlimitedCredits(uid, 30, 'Razorpay subscription completed');

  logger.info('Razorpay subscription completed', { uid, subId: sub.id, paidCount: sub.paid_count });
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION.PENDING (created but awaiting first payment)
// ─────────────────────────────────────────────────────────────────────────────

export async function handleSubscriptionPending(
  sub: RazorpaySubscriptionEntity,
): Promise<void> {
  const uid = sub.notes['uid'];
  if (!uid) return;

  logger.info('Razorpay subscription pending', { uid, subId: sub.id });
  // No action needed — user will complete payment in the checkout flow
}

// ─────────────────────────────────────────────────────────────────────────────
// PAYMENT.FAILED (individual attempt, not the final halt)
// ─────────────────────────────────────────────────────────────────────────────

export async function handlePaymentFailed(payment: RazorpayPaymentEntity): Promise<void> {
  if (!payment.subscription_id) return;

  const uid = await uidFromSubscriptionId(payment.subscription_id);
  if (!uid) return;

  await db.collection('notifications').add({
    userId:   uid,
    type:     'subscription_failed',
    title:    '❌ Payment failed',
    body:     `Payment attempt failed: ${payment.error_description ?? 'Unknown error'}. We'll retry shortly.`,
    deepLink: '/paywall',
    data:     {
      paymentId:      payment.id,
      subscriptionId: payment.subscription_id,
      errorCode:      payment.error_code ?? '',
      type:           'payment_failed',
    },
    isRead:    false,
    createdAt: nowISO(),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

async function _planFromRazorpayPlanId(rzpPlanId: string): Promise<PlanId> {
  const configs = getPlanConfigs();
  for (const [planId, config] of Object.entries(configs)) {
    if (config?.planId === rzpPlanId) return planId as PlanId;
  }
  return 'monthly';   // Default fallback
}

function _amountFromPlan(planId: PlanId): number {
  const amounts: Partial<Record<PlanId, number>> = {
    weekly: 149, monthly: 499, yearly: 2999,
  };
  return amounts[planId] ?? 0;
}
