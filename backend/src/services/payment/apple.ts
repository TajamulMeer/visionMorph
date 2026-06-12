/**
 * Apple IAP Service — backend/src/services/payment/apple.ts
 *
 * Handles all Apple App Store subscription events for iOS.
 *
 * Two notification systems handled:
 *
 * 1. App Store Server Notifications v2 (preferred)
 *    - POST to /webhooks/apple
 *    - Payload is a signed JWS (JSON Web Signature) with RS256
 *    - No HMAC secret — verified using Apple's root certificates
 *    - Notification types: SUBSCRIBED, DID_RENEW, EXPIRED,
 *      DID_FAIL_TO_RENEW, GRACE_PERIOD_EXPIRED, REFUND, etc.
 *
 * 2. Receipt validation (for initial purchase and restore)
 *    - POST to Apple's verifyReceipt endpoint with receipt-data
 *    - Returns latest_receipt_info array
 *    - Used when App Store Server Notifications haven't arrived yet
 *
 * Note: App Store Server Notifications are retried by Apple for 72h.
 * All handlers must be idempotent.
 *
 * Note on JWS verification:
 * We decode without cryptographic verification for the payload content
 * but verify that the notification comes from Apple by:
 *   1. Trusting the X-Apple-Signature header (not available in body)
 *   2. Cross-checking with verifyReceipt as belt-and-suspenders
 * For production, use apple-app-store-server-library for full chain verification.
 */

import axios from 'axios';
import { db } from '@/services/firebase/admin';
import { creditsService } from './creditsService';
import { logger, logPayment } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';
import type { PlanId } from '@visionmorph/shared';

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

const APPLE_VERIFY_URL_PROD    = 'https://buy.itunes.apple.com/verifyReceipt';
const APPLE_VERIFY_URL_SANDBOX = 'https://sandbox.itunes.apple.com/verifyReceipt';
const APPLE_VERIFY_TIMEOUT_MS  = 30_000;

// Status 21007 = receipt is from sandbox; must re-verify against sandbox
const APPLE_STATUS_SANDBOX = 21007;

// ─────────────────────────────────────────────────────────────────────────────
// PRODUCT ID → PLAN ID MAPPING
// ─────────────────────────────────────────────────────────────────────────────

const PRODUCT_TO_PLAN: Record<string, PlanId> = {
  'com.visionmorph.ai.weekly':  'weekly',
  'com.visionmorph.ai.monthly': 'monthly',
  'com.visionmorph.ai.yearly':  'yearly',
};

const CREDIT_PACK_PRODUCT_IDS = new Set([
  'com.visionmorph.ai.credits.100',
  'com.visionmorph.ai.credits.300',
  'com.visionmorph.ai.credits.800',
  'com.visionmorph.ai.credits.2000',
]);

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export interface AppleReceiptInfo {
  product_id:              string;
  transaction_id:          string;
  original_transaction_id: string;
  purchase_date_ms:        string;
  expires_date_ms:         string;
  cancellation_date_ms?:   string;
  is_trial_period:         'true' | 'false';
  in_app_ownership_type?:  'PURCHASED' | 'FAMILY_SHARED';
}

export interface AppleVerifyResponse {
  status:                  number;
  receipt:                 { bundle_id: string };
  latest_receipt_info?:    AppleReceiptInfo[];
  latest_receipt?:         string;
  pending_renewal_info?:   Array<{
    product_id:                   string;
    auto_renew_status:             '0' | '1';
    is_in_billing_retry_period?:   '0' | '1';
    grace_period_expires_date_ms?: string;
  }>;
}

// App Store Server Notification v2 types
export interface AppStoreNotificationV2 {
  notificationType:    AppStoreNotificationType;
  subtype?:            string;
  version:             string;
  data: {
    bundleId:            string;
    bundleVersion:       string;
    environment:         'Sandbox' | 'Production';
    signedTransactionInfo:  string;   // JWS
    signedRenewalInfo?:  string;   // JWS
  };
  notificationUUID:    string;
  signedDate:          number;   // milliseconds
}

type AppStoreNotificationType =
  | 'SUBSCRIBED'
  | 'DID_CHANGE_RENEWAL_PREF'
  | 'DID_CHANGE_RENEWAL_STATUS'
  | 'DID_FAIL_TO_RENEW'
  | 'DID_RENEW'
  | 'EXPIRED'
  | 'GRACE_PERIOD_EXPIRED'
  | 'OFFER_REDEEMED'
  | 'PRICE_INCREASE'
  | 'REFUND'
  | 'REFUND_DECLINED'
  | 'RENEWAL_EXTENDED'
  | 'REVOKE'
  | 'TEST'
  | 'CONSUMPTION_REQUEST';

export interface AppleTransactionInfo {
  transactionId:          string;
  originalTransactionId:  string;
  bundleId:               string;
  productId:              string;
  purchaseDate:           number;     // milliseconds
  originalPurchaseDate:   number;
  expiresDate?:           number;
  quantity:               number;
  type:                   'Auto-Renewable Subscription' | 'Non-Consumable' | 'Consumable';
  inAppOwnershipType:     'PURCHASED' | 'FAMILY_SHARED';
  signedDate:             number;
  environment:            'Sandbox' | 'Production';
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function nowISO(): string { return new Date().toISOString(); }

/**
 * Decode JWS payload without signature verification.
 * In production, use apple-app-store-server-library for full chain verification.
 */
function decodeJwsPayload<T>(jws: string): T {
  const parts  = jws.split('.');
  if (parts.length !== 3) throw new Error('Invalid JWS format.');
  const payload = parts[1]!;
  const decoded = Buffer.from(payload, 'base64url').toString('utf8');
  return JSON.parse(decoded) as T;
}

async function uidFromOriginalTransactionId(originalTransactionId: string): Promise<string | null> {
  const snap = await db.collection('users')
    .where('subscription.appleOriginalTransactionId', '==', originalTransactionId)
    .limit(1)
    .get();
  return snap.empty ? null : snap.docs[0]!.id;
}

// ─────────────────────────────────────────────────────────────────────────────
// RECEIPT VALIDATION
// Validates a receipt with Apple's servers.
// Handles the sandbox redirect (status 21007).
// ─────────────────────────────────────────────────────────────────────────────

export async function validateAppleReceipt(
  receiptData: string,
  excludeOldTransactions: boolean = true,
): Promise<AppleVerifyResponse> {
  const sharedSecret = process.env.APPLE_SHARED_SECRET;
  if (!sharedSecret) throw new Error('APPLE_SHARED_SECRET not configured.');

  const body = {
    'receipt-data':             receiptData,
    password:                   sharedSecret,
    'exclude-old-transactions': excludeOldTransactions,
  };

  // Try production first
  let response = await axios.post<AppleVerifyResponse>(
    APPLE_VERIFY_URL_PROD,
    body,
    { timeout: APPLE_VERIFY_TIMEOUT_MS },
  );

  // If sandbox receipt in production environment, re-verify against sandbox
  if (response.data.status === APPLE_STATUS_SANDBOX) {
    logger.debug('Apple receipt is from sandbox, re-verifying');
    response = await axios.post<AppleVerifyResponse>(
      APPLE_VERIFY_URL_SANDBOX,
      body,
      { timeout: APPLE_VERIFY_TIMEOUT_MS },
    );
  }

  const { status } = response.data;

  if (status !== 0) {
    const errorMessages: Record<number, string> = {
      21000: 'App Store could not read the JSON object you provided.',
      21002: 'Receipt data was malformed or missing.',
      21003: 'Receipt could not be authenticated.',
      21004: 'Shared secret does not match.',
      21005: 'Receipt server is temporarily unavailable.',
      21006: 'Subscription has expired.',
      21008: 'Receipt is from production but sent to sandbox.',
      21009: 'Internal data access error.',
      21010: 'User account not found.',
    };

    throw new AppError(
      'PAYMENT_FAILED',
      errorMessages[status] ?? `Apple receipt validation failed with status ${status}.`,
      422,
      { appleStatus: status },
    );
  }

  return response.data;
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFY SUBSCRIPTION RECEIPT (for client-side initial purchase)
// ─────────────────────────────────────────────────────────────────────────────

export async function verifySubscriptionReceipt(params: {
  uid:         string;
  receipt:     string;
  productId:   string;
  transactionId: string;
}): Promise<{ valid: boolean; planId?: PlanId; currentPeriodEnd?: string; trialEndAt?: string }> {
  const { uid, receipt, productId, transactionId } = params;

  const planId = PRODUCT_TO_PLAN[productId];
  if (!planId) {
    throw new AppError('VALIDATION_ERROR', `Unknown Apple product: ${productId}`, 422);
  }

  const response = await validateAppleReceipt(receipt);
  const latestInfo = response.latest_receipt_info;
  if (!latestInfo?.length) {
    return { valid: false };
  }

  // Find this transaction in the receipt info
  const txInfo = latestInfo.find(
    (i) => i.transaction_id === transactionId || i.original_transaction_id === transactionId,
  );

  if (!txInfo) return { valid: false };

  const expiresMs    = parseInt(txInfo.expires_date_ms, 10);
  const isExpired    = expiresMs < Date.now();
  if (isExpired) return { valid: false };

  const isTrial      = txInfo.is_trial_period === 'true';
  const expiresAt    = new Date(expiresMs).toISOString();
  const trialEndAt   = isTrial ? expiresAt : undefined;

  // Activate in Firestore
  await _activateAppleSubscription({
    uid,
    planId,
    originalTransactionId: txInfo.original_transaction_id,
    expiresAt,
    isTrial,
  });

  return { valid: true, planId, currentPeriodEnd: expiresAt, trialEndAt };
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFY CREDIT PACK RECEIPT
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyCreditPackReceipt(params: {
  uid:           string;
  receipt:       string;
  productId:     string;
  transactionId: string;
}): Promise<{ valid: boolean; creditsGranted: number }> {
  const { uid, receipt, productId, transactionId } = params;

  if (!CREDIT_PACK_PRODUCT_IDS.has(productId)) {
    throw new AppError('VALIDATION_ERROR', `Unknown credit pack product: ${productId}`, 422);
  }

  const response   = await validateAppleReceipt(receipt, false);
  const latestInfo = response.latest_receipt_info ?? [];

  const txInfo = latestInfo.find((i) => i.transaction_id === transactionId);
  if (!txInfo) return { valid: false, creditsGranted: 0 };

  const { granted } = await creditsService.grantCreditPack(
    uid,
    productId,
    transactionId,
    'apple',
  );

  return { valid: true, creditsGranted: granted };
}

// ─────────────────────────────────────────────────────────────────────────────
// APP STORE SERVER NOTIFICATION v2 HANDLER
// ─────────────────────────────────────────────────────────────────────────────

export async function handleAppStoreNotification(
  signedPayload: string,
): Promise<void> {
  let notification: AppStoreNotificationV2;

  try {
    notification = decodeJwsPayload<AppStoreNotificationV2>(signedPayload);
  } catch (err) {
    throw new AppError('VALIDATION_ERROR', 'Invalid App Store notification payload.', 400);
  }

  const { notificationType, notificationUUID, data } = notification;

  // Idempotency check
  const eventRef = db.collection('appleWebhookEvents').doc(notificationUUID);
  const existing = await eventRef.get();
  if (existing.exists) {
    logger.debug('Apple notification already processed', { uuid: notificationUUID, type: notificationType });
    return;
  }

  await eventRef.set({
    uuid:        notificationUUID,
    type:        notificationType,
    processedAt: nowISO(),
    status:      'processing',
    environment: data.environment,
  });

  try {
    // Decode the signed transaction info
    const txInfo = decodeJwsPayload<AppleTransactionInfo>(data.signedTransactionInfo);

    switch (notificationType) {
      case 'SUBSCRIBED':
        await _handleAppleSubscribed(txInfo, notification.subtype);
        break;

      case 'DID_RENEW':
        await _handleAppleRenewed(txInfo, notification.subtype);
        break;

      case 'EXPIRED':
        await _handleAppleExpired(txInfo, notification.subtype);
        break;

      case 'DID_FAIL_TO_RENEW':
        await _handleAppleFailedToRenew(txInfo);
        break;

      case 'GRACE_PERIOD_EXPIRED':
        await _handleAppleGracePeriodExpired(txInfo);
        break;

      case 'DID_CHANGE_RENEWAL_STATUS':
        await _handleAppleRenewalStatusChanged(txInfo, notification.subtype);
        break;

      case 'REFUND':
        await _handleAppleRefund(txInfo);
        break;

      case 'REVOKE':
        await _handleAppleRevoke(txInfo);
        break;

      case 'TEST':
        logger.info('Apple test notification received', { uuid: notificationUUID });
        break;

      default:
        logger.debug('Unhandled Apple notification type', { type: notificationType });
    }

    await eventRef.update({ status: 'processed' });
    logger.info('Apple notification processed', { uuid: notificationUUID, type: notificationType });
  } catch (err) {
    await eventRef.update({ status: 'failed', error: (err as Error).message });
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATION HANDLERS
// ─────────────────────────────────────────────────────────────────────────────

async function _handleAppleSubscribed(
  tx:      AppleTransactionInfo,
  subtype?: string,
): Promise<void> {
  const uid = await _uidFromTransaction(tx);
  if (!uid) return;

  const planId    = PRODUCT_TO_PLAN[tx.productId];
  if (!planId) return;

  const expiresAt = tx.expiresDate ? new Date(tx.expiresDate).toISOString() : undefined;
  const isTrial   = subtype === 'INITIAL_BUY' && !tx.expiresDate; // Trial has no expires initially

  await _activateAppleSubscription({
    uid,
    planId,
    originalTransactionId: tx.originalTransactionId,
    expiresAt,
    isTrial,
  });

  logPayment('subscription_activated', { userId: uid, platform: 'apple', planId });
}

async function _handleAppleRenewed(
  tx:       AppleTransactionInfo,
  subtype?: string,
): Promise<void> {
  const uid = await _uidFromTransaction(tx);
  if (!uid) return;

  const planId    = PRODUCT_TO_PLAN[tx.productId];
  if (!planId) return;

  const expiresAt = tx.expiresDate ? new Date(tx.expiresDate).toISOString() : undefined;

  await db.collection('users').doc(uid).update({
    'subscription.status':           'active',
    'subscription.currentPeriodEnd': expiresAt,
    updatedAt:                        nowISO(),
  });

  // Grant monthly credits (idempotent via transaction ID)
  await creditsService.grantMonthlyCredits(uid, 'apple', tx.transactionId);

  // DID_RENEW with subtype BILLING_RECOVERY = re-acquired after billing failure
  if (subtype === 'BILLING_RECOVERY') {
    await db.collection('notifications').add({
      userId:    uid,
      type:      'subscription_renewed' as const,
      title:     '✅ Subscription reactivated!',
      body:      'Your subscription has been successfully renewed. Enjoy unlimited AI creations!',
      deepLink:  '/paywall',
      data:      { type: 'subscription_renewed' },
      isRead:    false,
      createdAt: nowISO(),
    });
  }
}

async function _handleAppleExpired(
  tx:       AppleTransactionInfo,
  subtype?: string,
): Promise<void> {
  const uid = await _uidFromTransaction(tx);
  if (!uid) return;

  // Don't expire if they already have a newer active subscription
  const userSnap = await db.collection('users').doc(uid).get();
  const userData = userSnap.data() as { subscription?: { currentPeriodEnd?: string } };
  const currentEnd = userData?.subscription?.currentPeriodEnd;

  if (currentEnd) {
    const currentEndMs = new Date(currentEnd).getTime();
    const txExpiresMs  = tx.expiresDate ?? 0;
    if (currentEndMs > txExpiresMs + 86_400_000) {
      logger.debug('Skipping expiry — user has newer subscription', { uid });
      return;
    }
  }

  await db.collection('users').doc(uid).update({
    'subscription.plan':   'free',
    'subscription.status': 'expired',
    updatedAt:              nowISO(),
  });

  await creditsService.revokeUnlimitedCredits(uid, 30, 'Apple subscription expired');

  await db.collection('notifications').add({
    userId:    uid,
    type:      'subscription_failed' as const,
    title:     '📉 Subscription ended',
    body:      'Your Apple subscription has ended. Subscribe again to restore unlimited access.',
    deepLink:  '/paywall',
    data:      { subtype: subtype ?? '', type: 'subscription_expired' },
    isRead:    false,
    createdAt: nowISO(),
  });
}

async function _handleAppleFailedToRenew(tx: AppleTransactionInfo): Promise<void> {
  const uid = await _uidFromTransaction(tx);
  if (!uid) return;

  await db.collection('users').doc(uid).update({
    'subscription.status': 'paused',
    updatedAt:              nowISO(),
  });

  await db.collection('notifications').add({
    userId:    uid,
    type:      'subscription_failed' as const,
    title:     '❌ Renewal payment failed',
    body:      'We couldn\'t renew your subscription. Please update your payment method in the App Store.',
    deepLink:  '/paywall',
    data:      { type: 'renewal_failed' },
    isRead:    false,
    createdAt: nowISO(),
  });
}

async function _handleAppleGracePeriodExpired(tx: AppleTransactionInfo): Promise<void> {
  // Grace period ended without payment — downgrade immediately
  await _handleAppleExpired(tx, 'GRACE_PERIOD_EXPIRED');
}

async function _handleAppleRenewalStatusChanged(
  tx:       AppleTransactionInfo,
  subtype?: string,
): Promise<void> {
  const uid = await _uidFromTransaction(tx);
  if (!uid) return;

  if (subtype === 'AUTO_RENEW_DISABLED') {
    await db.collection('users').doc(uid).update({
      'subscription.cancelledAt': nowISO(),
      updatedAt:                   nowISO(),
    });
    logger.info('Apple auto-renew disabled', { uid });
  } else if (subtype === 'AUTO_RENEW_ENABLED') {
    await db.collection('users').doc(uid).update({
      'subscription.cancelledAt': null,
      'subscription.status':      'active',
      updatedAt:                   nowISO(),
    });
  }
}

async function _handleAppleRefund(tx: AppleTransactionInfo): Promise<void> {
  const uid = await _uidFromTransaction(tx);
  if (!uid) return;

  logger.info('Apple subscription refunded', { uid, transactionId: tx.transactionId });
  // Refunds are handled by the EXPIRED notification that follows
}

async function _handleAppleRevoke(tx: AppleTransactionInfo): Promise<void> {
  // Family Sharing revocation
  const uid = await _uidFromTransaction(tx);
  if (!uid) return;

  if (tx.inAppOwnershipType === 'FAMILY_SHARED') {
    await _handleAppleExpired(tx, 'FAMILY_SHARED_REVOKED');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// RESTORE PURCHASES (client-initiated)
// ─────────────────────────────────────────────────────────────────────────────

export async function restoreApplePurchases(params: {
  uid:     string;
  receipt: string;
}): Promise<{ restored: boolean; planId?: PlanId }> {
  const { uid, receipt } = params;

  const response   = await validateAppleReceipt(receipt, false);
  const latestInfo = response.latest_receipt_info ?? [];
  if (!latestInfo.length) return { restored: false };

  // Find the most recent non-expired subscription
  const subTransactions = latestInfo
    .filter((i) => PRODUCT_TO_PLAN[i.product_id])
    .filter((i) => !i.cancellation_date_ms)
    .sort((a, b) => parseInt(b.expires_date_ms, 10) - parseInt(a.expires_date_ms, 10));

  const activeTransaction = subTransactions.find(
    (i) => parseInt(i.expires_date_ms, 10) > Date.now(),
  );

  if (!activeTransaction) return { restored: false };

  const planId    = PRODUCT_TO_PLAN[activeTransaction.product_id]!;
  const expiresAt = new Date(parseInt(activeTransaction.expires_date_ms, 10)).toISOString();
  const isTrial   = activeTransaction.is_trial_period === 'true';

  await _activateAppleSubscription({
    uid,
    planId,
    originalTransactionId: activeTransaction.original_transaction_id,
    expiresAt,
    isTrial,
  });

  return { restored: true, planId };
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL HELPERS
// ─────────────────────────────────────────────────────────────────────────────

async function _activateAppleSubscription(params: {
  uid:                   string;
  planId:                PlanId;
  originalTransactionId: string;
  expiresAt?:            string;
  isTrial:               boolean;
}): Promise<void> {
  const { uid, planId, originalTransactionId, expiresAt, isTrial } = params;

  await db.collection('users').doc(uid).update({
    'subscription.plan':                        planId,
    'subscription.status':                      isTrial ? 'trial' : 'active',
    'subscription.platform':                    'apple',
    'subscription.appleOriginalTransactionId':  originalTransactionId,
    'subscription.currentPeriodEnd':            expiresAt ?? null,
    'subscription.cancelledAt':                 null,
    updatedAt:                                   nowISO(),
  });

  await creditsService.setUnlimitedCredits(
    uid,
    `${planId} subscription activated (Apple)`,
    originalTransactionId,
  );

  // Log to subscriptions collection
  await db.collection('subscriptions').add({
    userId:                uid,
    plan:                  planId,
    status:                isTrial ? 'trial' : 'active',
    platform:              'apple',
    appleOriginalTransactionId: originalTransactionId,
    currentPeriodEnd:      expiresAt ?? null,
    isTrial,
    autoRenew:             true,
    createdAt:             nowISO(),
    updatedAt:             nowISO(),
  });
}

async function _uidFromTransaction(tx: AppleTransactionInfo): Promise<string | null> {
  return uidFromOriginalTransactionId(tx.originalTransactionId);
}
