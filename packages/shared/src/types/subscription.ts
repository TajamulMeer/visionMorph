/**
 * Subscription, payment, and billing TypeScript types
 */

import type { PlanId, PlanStatus, Platform } from './user';

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION PLAN DEFINITION
// ─────────────────────────────────────────────────────────────────────────────

export interface PlanFeature {
  label: string;
  included: boolean;
  highlight?: boolean;
}

export interface SubscriptionPlan {
  id: PlanId;
  name: string;
  tagline: string;
  priceINR: number;
  priceUSD: number;
  interval: 'week' | 'month' | 'year' | null;
  razorpayPlanId: string | null;
  iapProductId: string | null;
  features: PlanFeature[];
  isMostPopular?: boolean;
  savings?: string;

  // Generation limits
  monthlyGenerations: number;   // -1 = unlimited
  dailyGenerations:   number;   // -1 = unlimited
  maxResolution:      'standard' | 'hd' | '2k' | '4k';
  hasWatermark:       boolean;
  hasVideoGeneration: boolean;
  hasPriorityQueue:   boolean;
  hasCloudBackup:     boolean;
  cloudBackupGB?:     number;
  creditsPerMonth:    number;   // -1 = unlimited
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION DOCUMENT (Firestore)
// ─────────────────────────────────────────────────────────────────────────────

export interface SubscriptionDocument {
  id: string;
  userId: string;
  plan: PlanId;
  status: PlanStatus;
  platform: Platform;

  // Provider IDs
  razorpaySubscriptionId?: string;
  razorpayCustomerId?: string;
  appleOriginalTransactionId?: string;
  googlePurchaseToken?: string;

  // Pricing
  amount: number;
  currency: 'INR' | 'USD';

  // Lifecycle dates (ISO 8601)
  trialStartAt?: string;
  trialEndAt?: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelledAt?: string;
  cancelReason?: string;

  // Metadata
  isTrial: boolean;
  autoRenew: boolean;
  paymentMethod?: PaymentMethodSummary;

  createdAt: string;
  updatedAt: string;
}

export interface PaymentMethodSummary {
  type: 'card' | 'upi' | 'netbanking' | 'wallet' | 'apple_pay' | 'google_pay';
  last4?: string;
  brand?: string;      // visa, mastercard, amex
  expiryMonth?: number;
  expiryYear?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// CREDIT TRANSACTION
// ─────────────────────────────────────────────────────────────────────────────

export type CreditTransactionType =
  | 'generation_deduct'
  | 'monthly_grant'
  | 'daily_bonus'
  | 'referral_bonus'
  | 'purchase'
  | 'refund'
  | 'admin_grant'
  | 'promo';

export interface CreditTransaction {
  id: string;
  userId: string;
  type: CreditTransactionType;
  amount: number;      // positive = credit added, negative = deducted
  balanceAfter: number;
  description: string;
  generationId?: string;
  referenceId?: string;   // Razorpay payment ID, IAP transaction ID, etc.
  createdAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// API REQUEST / RESPONSE TYPES
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateTrialRequest {
  planId: 'monthly';
  platform: 'razorpay';
  paymentMethodId?: string;
}

export interface CreateTrialResponse {
  subscriptionId?: string;
  trialEndAt: string;
  keyId?: string;
}

export interface CreateSubscriptionRequest {
  planId: PlanId;
  platform: 'razorpay';
  paymentMethodId?: string;
}

export interface CreateSubscriptionResponse {
  subscriptionId: string;
  razorpaySubscriptionId?: string;
  razorpayKeyId?: string;
  status: PlanStatus;
  currentPeriodEnd: string;
}

export interface CancelSubscriptionRequest {
  reason?: string;
  feedback?: string;
  cancelImmediately?: boolean;
}

export interface CancelSubscriptionResponse {
  success: boolean;
  cancelledAt: string;
  accessUntil: string;
}

export interface VerifyIAPRequest {
  platform: 'apple' | 'google';
  receipt?: string;            // Apple receipt data (base64)
  purchaseToken?: string;      // Google purchase token
  productId: string;
  transactionId: string;
}

export interface VerifyIAPResponse {
  valid: boolean;
  planId: PlanId;
  expiresAt: string;
  isTrial: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// WEBHOOK EVENT TYPES
// ─────────────────────────────────────────────────────────────────────────────

export type RazorpayEventType =
  | 'subscription.activated'
  | 'subscription.charged'
  | 'subscription.halted'
  | 'subscription.cancelled'
  | 'subscription.completed';
