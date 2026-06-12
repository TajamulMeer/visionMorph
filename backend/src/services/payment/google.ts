/**
 * Google Play Billing Service — backend/src/services/payment/google.ts
 *
 * Handles Google Play subscription billing for Android.
 *
 * Two mechanisms:
 *
 * 1. Real-Time Developer Notifications (RTDN) via Google Cloud Pub/Sub
 *    - POST to /webhooks/google receives Pub/Sub messages
 *    - Message data is base64-encoded DeveloperNotification JSON
 *    - Notification types: SUBSCRIPTION_PURCHASED, SUBSCRIPTION_RENEWED,
 *      SUBSCRIPTION_CANCELED, SUBSCRIPTION_EXPIRED, etc.
 *
 * 2. Purchases.subscriptions.get (Android Publisher API)
 *    - Called to verify purchase token and get subscription state
 *    - Used for initial purchase verification and restore
 *    - Requires Google Service Account credentials
 *    - Requires acknowledgePurchase for purchases within 3 days
 *
 * Note on acknowledgement:
 * Google requires acknowledging purchases within 3 days.
 * Unacknowledged purchases are automatically refunded.
 * acknowledgePurchase is called after verifying with our backend.
 *
 * Note on credentials:
 * Uses a service account JSON key (GOOGLE_PLAY_SERVICE_ACCOUNT_PATH)
 * or inline JSON (GOOGLE_PLAY_SERVICE_ACCOUNT_JSON).
 * Scopes: https://www.googleapis.com/auth/androidpublisher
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

const ANDROID_PUBLISHER_BASE  = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const GOOGLE_AUTH_URL          = 'https://oauth2.googleapis.com/token';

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
// GOOGLE SUBSCRIPTION NOTIFICATION TYPES
// ─────────────────────────────────────────────────────────────────────────────

export enum SubscriptionNotificationType {
  SUBSCRIPTION_RECOVERED          = 1,
  SUBSCRIPTION_RENEWED            = 2,
  SUBSCRIPTION_CANCELED           = 3,
  SUBSCRIPTION_PURCHASED          = 4,
  SUBSCRIPTION_ON_HOLD            = 5,
  SUBSCRIPTION_IN_GRACE_PERIOD    = 6,
  SUBSCRIPTION_RESTARTED          = 7,
  SUBSCRIPTION_PRICE_CHANGE_CONFIRMED = 8,
  SUBSCRIPTION_DEFERRED           = 9,
  SUBSCRIPTION_PAUSED             = 10,
  SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED = 11,
  SUBSCRIPTION_REVOKED            = 12,
  SUBSCRIPTION_EXPIRED            = 13,
}

export enum OneTimeProductNotificationType {
  ONE_TIME_PRODUCT_PURCHASED = 1,
  ONE_TIME_PRODUCT_CANCELED  = 2,
}

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export interface DeveloperNotification {
  version:            string;
  packageName:        string;
  eventTimeMillis:    string;
  subscriptionNotification?: SubscriptionNotification;
  oneTimeProductNotification?: OneTimeProductNotification;
  testNotification?:  { version: string };
}

export interface SubscriptionNotification {
  version:           string;
  notificationType:  SubscriptionNotificationType;
  purchaseToken:     string;
  subscriptionId:    string;
}

export interface OneTimeProductNotification {
  version:          string;
  notificationType: OneTimeProductNotificationType;
  purchaseToken:    string;
  sku:              string;
}

export interface GoogleSubscriptionPurchase {
  kind:               string;
  startTimeMillis:    string;
  expiryTimeMillis:   string;
  autoRenewing:       boolean;
  priceCurrencyCode:  string;
  priceAmountMicros:  string;
  countryCode:        string;
  paymentState:       number;   // 0=pending, 1=received, 2=free trial, 3=deferred
  cancelReason?:      number;   // 0=user, 1=system, 2=replaced, 3=developer
  userCancellationTimeMillis?: string;
  orderId:            string;
  purchaseType?:      number;   // 0=test, 1=promo; absent=regular
  acknowledgementState: number; // 0=pending, 1=acknowledged
  linkedPurchaseToken?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// GOOGLE AUTH — service account access token
// ─────────────────────────────────────────────────────────────────────────────

interface ServiceAccountCredentials {
  client_email:  string;
  private_key:   string;
  private_key_id?: string;
}

let _accessToken:    string | null = null;
let _accessTokenExp: number = 0;

async function getAccessToken(): Promise<string> {
  if (_accessToken && Date.now() < _accessTokenExp - 60_000) {
    return _accessToken;
  }

  const credentials = loadServiceAccountCredentials();
  const now         = Math.floor(Date.now() / 1000);

  // Build JWT assertion manually (avoid jsonwebtoken dependency)
  const header  = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss:   credentials.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud:   GOOGLE_AUTH_URL,
    exp:   now + 3600,
    iat:   now,
  })).toString('base64url');

  const signingInput = `${header}.${payload}`;

  // Sign with private key using Node.js built-ins
  const { createSign } = await import('crypto');
  const sign = createSign('RSA-SHA256');
  sign.update(signingInput);
  const signature = sign.sign(credentials.private_key, 'base64url');

  const jwt = `${signingInput}.${signature}`;

  // Exchange JWT for access token
  const response = await axios.post<{ access_token: string; expires_in: number }>(
    GOOGLE_AUTH_URL,
    new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion:  jwt,
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
  );

  _accessToken    = response.data.access_token;
  _accessTokenExp = Date.now() + (response.data.expires_in * 1000);

  return _accessToken;
}

function loadServiceAccountCredentials(): ServiceAccountCredentials {
  const jsonStr = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (jsonStr) {
    return JSON.parse(jsonStr) as ServiceAccountCredentials;
  }

  const jsonPath = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH;
  if (jsonPath) {
    const { readFileSync } = require('fs') as typeof import('fs');
    return JSON.parse(readFileSync(jsonPath, 'utf8')) as ServiceAccountCredentials;
  }

  throw new Error('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON or GOOGLE_PLAY_SERVICE_ACCOUNT_PATH must be set.');
}

function getPackageName(): string {
  const pkg = process.env.GOOGLE_PLAY_PACKAGE_NAME;
  if (!pkg) throw new Error('GOOGLE_PLAY_PACKAGE_NAME not configured.');
  return pkg;
}

// ─────────────────────────────────────────────────────────────────────────────
// ANDROID PUBLISHER API CALLS
// ─────────────────────────────────────────────────────────────────────────────

async function getSubscriptionPurchase(
  subscriptionId: string,
  purchaseToken:  string,
): Promise<GoogleSubscriptionPurchase> {
  const token       = await getAccessToken();
  const packageName = getPackageName();

  const response = await axios.get<GoogleSubscriptionPurchase>(
    `${ANDROID_PUBLISHER_BASE}/applications/${packageName}/purchases/subscriptions/${subscriptionId}/tokens/${purchaseToken}`,
    {
      headers:  { Authorization: `Bearer ${token}` },
      timeout:  20_000,
    },
  );

  return response.data;
}

async function acknowledgePurchase(
  subscriptionId: string,
  purchaseToken:  string,
): Promise<void> {
  const token       = await getAccessToken();
  const packageName = getPackageName();

  try {
    await axios.post(
      `${ANDROID_PUBLISHER_BASE}/applications/${packageName}/purchases/subscriptions/${subscriptionId}/tokens/${purchaseToken}:acknowledge`,
      {},
      { headers: { Authorization: `Bearer ${token}` }, timeout: 20_000 },
    );
    logger.debug('Google purchase acknowledged', { subscriptionId });
  } catch (err) {
    // Non-fatal if already acknowledged
    const e = err as { response?: { status?: number } };
    if (e.response?.status !== 400) throw err;
  }
}

async function getProductPurchase(
  productId:     string,
  purchaseToken: string,
): Promise<{
  purchaseTimeMillis: string;
  purchaseState:      number;
  consumptionState:   number;
  orderId:            string;
  acknowledgementState: number;
}> {
  const token       = await getAccessToken();
  const packageName = getPackageName();

  const response = await axios.get(
    `${ANDROID_PUBLISHER_BASE}/applications/${packageName}/purchases/products/${productId}/tokens/${purchaseToken}`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: 20_000 },
  );

  return response.data;
}

async function consumeProductPurchase(
  productId:     string,
  purchaseToken: string,
): Promise<void> {
  const token       = await getAccessToken();
  const packageName = getPackageName();

  await axios.post(
    `${ANDROID_PUBLISHER_BASE}/applications/${packageName}/purchases/products/${productId}/tokens/${purchaseToken}:consume`,
    {},
    { headers: { Authorization: `Bearer ${token}` }, timeout: 20_000 },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function nowISO(): string { return new Date().toISOString(); }

async function uidFromPurchaseToken(purchaseToken: string): Promise<string | null> {
  const snap = await db.collection('users')
    .where('subscription.googlePurchaseToken', '==', purchaseToken)
    .limit(1)
    .get();
  return snap.empty ? null : snap.docs[0]!.id;
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFY SUBSCRIPTION PURCHASE (client-side initial purchase)
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyGoogleSubscription(params: {
  uid:            string;
  purchaseToken:  string;
  subscriptionId: string;
  orderId:        string;
}): Promise<{
  valid:            boolean;
  planId?:          PlanId;
  currentPeriodEnd?: string;
}> {
  const { uid, purchaseToken, subscriptionId, orderId } = params;

  const planId = PRODUCT_TO_PLAN[subscriptionId];
  if (!planId) {
    throw new AppError('VALIDATION_ERROR', `Unknown Google subscription: ${subscriptionId}`, 422);
  }

  // Idempotency — check if this order was already processed
  const idempKey = `google:sub:${orderId}`;
  const existing = await db.collection('creditTransactions')
    .where('idempotencyKey', '==', idempKey)
    .limit(1)
    .get();
  if (!existing.empty) {
    return { valid: true, planId };
  }

  // Verify with Google Play
  const purchase = await getSubscriptionPurchase(subscriptionId, purchaseToken);

  // paymentState: 0=pending, 1=received, 2=free trial
  if (purchase.paymentState === 0) {
    return { valid: false };
  }

  const expiresAt = new Date(parseInt(purchase.expiryTimeMillis, 10)).toISOString();

  // Activate in Firestore
  await _activateGoogleSubscription({
    uid,
    planId,
    purchaseToken,
    expiresAt,
    orderId:        purchase.orderId,
    autoRenewing:   purchase.autoRenewing,
  });

  // Acknowledge the purchase (required within 3 days)
  await acknowledgePurchase(subscriptionId, purchaseToken);

  return { valid: true, planId, currentPeriodEnd: expiresAt };
}

// ─────────────────────────────────────────────────────────────────────────────
// VERIFY CREDIT PACK PURCHASE
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyGoogleCreditPack(params: {
  uid:           string;
  purchaseToken: string;
  productId:     string;
  orderId:       string;
}): Promise<{ valid: boolean; creditsGranted: number }> {
  const { uid, purchaseToken, productId, orderId } = params;

  if (!CREDIT_PACK_PRODUCT_IDS.has(productId)) {
    throw new AppError('VALIDATION_ERROR', `Unknown credit pack: ${productId}`, 422);
  }

  // Verify with Google Play
  const purchase = await getProductPurchase(productId, purchaseToken);
  if (purchase.purchaseState !== 0) { // 0 = purchased
    return { valid: false, creditsGranted: 0 };
  }

  // Grant credits (idempotent)
  const { granted } = await creditsService.grantCreditPack(
    uid,
    productId,
    orderId,
    'google',
  );

  // Consume the purchase (allows re-purchasing)
  await consumeProductPurchase(productId, purchaseToken);

  return { valid: true, creditsGranted: granted };
}

// ─────────────────────────────────────────────────────────────────────────────
// RTDN WEBHOOK HANDLER
// ─────────────────────────────────────────────────────────────────────────────

export interface PubSubMessage {
  message: {
    data:        string;   // base64-encoded DeveloperNotification
    messageId:   string;
    publishTime: string;
    attributes?: Record<string, string>;
  };
  subscription: string;
}

export async function handleGoogleRTDN(pubsubMessage: PubSubMessage): Promise<void> {
  const { message } = pubsubMessage;

  // Decode base64 DeveloperNotification
  let notification: DeveloperNotification;
  try {
    const decoded = Buffer.from(message.data, 'base64').toString('utf8');
    notification  = JSON.parse(decoded) as DeveloperNotification;
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid Pub/Sub message data.', 400);
  }

  // Idempotency — use messageId
  const eventRef = db.collection('googleWebhookEvents').doc(message.messageId);
  const existing = await eventRef.get();
  if (existing.exists) {
    logger.debug('Google RTDN already processed', { messageId: message.messageId });
    return;
  }

  await eventRef.set({
    messageId:   message.messageId,
    publishTime: message.publishTime,
    processedAt: nowISO(),
    status:      'processing',
  });

  try {
    // Test notification
    if (notification.testNotification) {
      logger.info('Google Play test notification received');
      await eventRef.update({ status: 'processed' });
      return;
    }

    // Subscription notification
    if (notification.subscriptionNotification) {
      await _handleSubscriptionNotification(
        notification.subscriptionNotification,
        notification.packageName,
      );
    }

    // One-time product notification
    if (notification.oneTimeProductNotification) {
      await _handleOneTimeProductNotification(notification.oneTimeProductNotification);
    }

    await eventRef.update({ status: 'processed' });
    logger.info('Google RTDN processed', {
      messageId: message.messageId,
      type:      notification.subscriptionNotification?.notificationType
        ?? notification.oneTimeProductNotification?.notificationType,
    });
  } catch (err) {
    await eventRef.update({ status: 'failed', error: (err as Error).message });
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION NOTIFICATION HANDLER
// ─────────────────────────────────────────────────────────────────────────────

async function _handleSubscriptionNotification(
  notif:       SubscriptionNotification,
  packageName: string,
): Promise<void> {
  const { notificationType, purchaseToken, subscriptionId } = notif;
  const planId = PRODUCT_TO_PLAN[subscriptionId];
  if (!planId) {
    logger.warn('Unknown Google subscription ID in RTDN', { subscriptionId });
    return;
  }

  // Fetch live subscription state from Play API
  let purchase: GoogleSubscriptionPurchase;
  try {
    purchase = await getSubscriptionPurchase(subscriptionId, purchaseToken);
  } catch (err) {
    logger.error('Failed to fetch Google subscription for RTDN', { subscriptionId, err });
    return;
  }

  const uid      = await uidFromPurchaseToken(purchaseToken)
    ?? await _uidFromOrderId(purchase.orderId);
  if (!uid) {
    logger.warn('Could not resolve uid for Google RTDN', { subscriptionId, orderId: purchase.orderId });
    return;
  }

  const expiresAt = new Date(parseInt(purchase.expiryTimeMillis, 10)).toISOString();

  switch (notificationType) {
    case SubscriptionNotificationType.SUBSCRIPTION_PURCHASED: {
      await _activateGoogleSubscription({
        uid, planId, purchaseToken, expiresAt,
        orderId:      purchase.orderId,
        autoRenewing: purchase.autoRenewing,
      });
      await acknowledgePurchase(subscriptionId, purchaseToken);
      logPayment('subscription_activated', { userId: uid, platform: 'google', planId });
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_RENEWED:
    case SubscriptionNotificationType.SUBSCRIPTION_RECOVERED: {
      await db.collection('users').doc(uid).update({
        'subscription.status':           'active',
        'subscription.currentPeriodEnd': expiresAt,
        'subscription.googlePurchaseToken': purchaseToken,
        updatedAt:                          nowISO(),
      });

      // Grant monthly credits (idempotent via orderId)
      await creditsService.grantMonthlyCredits(uid, 'google', purchase.orderId);

      if (notificationType === SubscriptionNotificationType.SUBSCRIPTION_RECOVERED) {
        await db.collection('notifications').add({
          userId:    uid,
          type:      'subscription_renewed' as const,
          title:     '✅ Subscription reactivated!',
          body:      'Your subscription has been successfully reactivated.',
          deepLink:  '/paywall',
          data:      { type: 'subscription_recovered' },
          isRead:    false,
          createdAt: nowISO(),
        });
      }
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_CANCELED: {
      await db.collection('users').doc(uid).update({
        'subscription.status':      'cancelled',
        'subscription.cancelledAt': nowISO(),
        updatedAt:                   nowISO(),
      });
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_EXPIRED: {
      await db.collection('users').doc(uid).update({
        'subscription.plan':   'free',
        'subscription.status': 'expired',
        updatedAt:              nowISO(),
      });
      await creditsService.revokeUnlimitedCredits(uid, 30, 'Google subscription expired');
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_ON_HOLD:
    case SubscriptionNotificationType.SUBSCRIPTION_IN_GRACE_PERIOD: {
      await db.collection('users').doc(uid).update({
        'subscription.status': 'paused',
        updatedAt:              nowISO(),
      });

      await db.collection('notifications').add({
        userId:    uid,
        type:      'subscription_failed' as const,
        title:     '⚠️ Subscription on hold',
        body:      'Your subscription has been paused. Update your payment method in Google Play to restore access.',
        deepLink:  '/paywall',
        data:      { type: 'subscription_on_hold' },
        isRead:    false,
        createdAt: nowISO(),
      });
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_RESTARTED: {
      await _activateGoogleSubscription({
        uid, planId, purchaseToken, expiresAt,
        orderId:      purchase.orderId,
        autoRenewing: purchase.autoRenewing,
      });
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_PAUSED:
    case SubscriptionNotificationType.SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED: {
      await db.collection('users').doc(uid).update({
        'subscription.status': 'paused',
        updatedAt:              nowISO(),
      });
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_REVOKED: {
      await db.collection('users').doc(uid).update({
        'subscription.plan':   'free',
        'subscription.status': 'expired',
        updatedAt:              nowISO(),
      });
      await creditsService.revokeUnlimitedCredits(uid, 30, 'Google subscription revoked');
      break;
    }

    case SubscriptionNotificationType.SUBSCRIPTION_PRICE_CHANGE_CONFIRMED:
    case SubscriptionNotificationType.SUBSCRIPTION_DEFERRED:
      // Informational — no action needed
      break;

    default:
      logger.debug('Unhandled Google subscription notification type', { notificationType });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME PRODUCT NOTIFICATION (credit packs)
// ─────────────────────────────────────────────────────────────────────────────

async function _handleOneTimeProductNotification(
  notif: OneTimeProductNotification,
): Promise<void> {
  if (notif.notificationType !== OneTimeProductNotificationType.ONE_TIME_PRODUCT_PURCHASED) return;
  if (!CREDIT_PACK_PRODUCT_IDS.has(notif.sku)) return;

  // The purchase was already handled via verifyGoogleCreditPack on the client flow.
  // RTDN is belt-and-suspenders — skip if already consumed.
  logger.debug('Google one-time product notification', { sku: notif.sku });
}

// ─────────────────────────────────────────────────────────────────────────────
// RESTORE PURCHASES (client-initiated)
// ─────────────────────────────────────────────────────────────────────────────

export async function restoreGooglePurchases(params: {
  uid:            string;
  purchaseToken:  string;
  subscriptionId: string;
}): Promise<{ restored: boolean; planId?: PlanId }> {
  const { uid, purchaseToken, subscriptionId } = params;

  const planId = PRODUCT_TO_PLAN[subscriptionId];
  if (!planId) return { restored: false };

  try {
    const purchase = await getSubscriptionPurchase(subscriptionId, purchaseToken);
    const isActive = parseInt(purchase.expiryTimeMillis, 10) > Date.now();

    if (!isActive) return { restored: false };

    const expiresAt = new Date(parseInt(purchase.expiryTimeMillis, 10)).toISOString();

    await _activateGoogleSubscription({
      uid, planId, purchaseToken, expiresAt,
      orderId:      purchase.orderId,
      autoRenewing: purchase.autoRenewing,
    });

    return { restored: true, planId };
  } catch {
    return { restored: false };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL HELPERS
// ─────────────────────────────────────────────────────────────────────────────

async function _activateGoogleSubscription(params: {
  uid:           string;
  planId:        PlanId;
  purchaseToken: string;
  expiresAt:     string;
  orderId:       string;
  autoRenewing:  boolean;
}): Promise<void> {
  const { uid, planId, purchaseToken, expiresAt, orderId, autoRenewing } = params;

  await db.collection('users').doc(uid).update({
    'subscription.plan':                planId,
    'subscription.status':              'active',
    'subscription.platform':            'google',
    'subscription.googlePurchaseToken': purchaseToken,
    'subscription.currentPeriodEnd':    expiresAt,
    'subscription.cancelledAt':         null,
    updatedAt:                           nowISO(),
  });

  await creditsService.setUnlimitedCredits(
    uid,
    `${planId} subscription activated (Google Play)`,
    orderId,
  );

  await db.collection('subscriptions').add({
    userId:              uid,
    plan:                planId,
    status:              'active',
    platform:            'google',
    googlePurchaseToken: purchaseToken,
    currentPeriodEnd:    expiresAt,
    orderId,
    isTrial:             false,
    autoRenew:           autoRenewing,
    createdAt:           nowISO(),
    updatedAt:           nowISO(),
  });
}

async function _uidFromOrderId(orderId: string): Promise<string | null> {
  // Order IDs look like GPA.xxxx..0 (auto-renewing) or GPA.xxxx..0..0 (subsequent renewals)
  // Strip the renewal suffix to get the base order ID
  const baseOrderId = orderId.split('..').slice(0, 2).join('..');

  for (const id of [orderId, baseOrderId]) {
    const snap = await db.collection('purchaseHistory')
      .where('googleOrderId', '==', id)
      .limit(1)
      .get();
    if (!snap.empty) return (snap.docs[0]!.data() as { userId?: string })?.userId ?? null;
  }

  return null;
}
