/**
 * User-related TypeScript types
 * Shared between mobile app and backend
 */

// ─────────────────────────────────────────────────────────────────────────────
// ENUMS (as string literals for JSON serialisation safety)
// ─────────────────────────────────────────────────────────────────────────────

export type UserRole = 'user' | 'creator' | 'admin';
export type AuthProvider = 'google' | 'apple' | 'email' | 'phone' | 'guest';
export type PlanId = 'free' | 'weekly' | 'monthly' | 'yearly';
export type PlanStatus = 'active' | 'trial' | 'expired' | 'cancelled' | 'paused';
export type Platform = 'razorpay' | 'apple' | 'google' | 'none';
export type Resolution = 'standard' | 'hd' | '2k' | '4k';

// ─────────────────────────────────────────────────────────────────────────────
// USER
// ─────────────────────────────────────────────────────────────────────────────

export interface User {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  handle: string;
  role: UserRole;
  authProvider: AuthProvider;
  isVerified: boolean;
  isGuest: boolean;
  isBanned: boolean;
  banReason?: string;

  subscription: UserSubscription;
  credits: number;
  lifetimeCredits: number;

  streak: UserStreak;
  referral: UserReferral;
  stats: UserStats;
  preferences: UserPreferences;
  pushTokens: string[];

  createdAt: string;      // ISO 8601
  updatedAt: string;
  lastActiveAt: string;
}

export interface UserSubscription {
  plan: PlanId;
  status: PlanStatus;
  platform: Platform;

  // External IDs
  razorpayCustomerId?: string;
  razorpaySubscriptionId?: string;
  appleOriginalTransactionId?: string;
  googlePurchaseToken?: string;

  // Dates
  trialStartAt?: string;
  trialEndAt?: string;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  cancelledAt?: string;
  cancelReason?: string;
}

export interface UserStreak {
  current: number;      // Current consecutive days
  longest: number;      // All-time longest streak
  lastClaimedAt: string | null;
  totalDaysActive: number;
}

export interface UserReferral {
  code: string;         // User's own referral code
  referredByCode?: string;
  referredByUid?: string;
  referralsCount: number;
  creditsEarned: number;
}

export interface UserStats {
  totalGenerations: number;
  totalPhotos: number;
  totalVideos: number;
  totalFollowers: number;
  totalFollowing: number;
  totalLikes: number;
  totalShares: number;
}

export interface UserPreferences {
  defaultStyleId?: string;
  defaultResolution: Resolution;
  defaultCreativity: number;   // 1–10
  defaultSimilarity: number;   // 1–10
  pushNotifications: boolean;
  emailNotifications: boolean;
  showWatermark: boolean;       // false when on paid plan
  language: string;             // BCP 47 e.g. 'en', 'hi'
  theme: 'dark';               // Only dark supported
  hapticFeedback: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// AUTH
// ─────────────────────────────────────────────────────────────────────────────

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;   // Unix timestamp ms
}

export interface AuthState {
  user: User | null;
  tokens: AuthTokens | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isGuest: boolean;
  error: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC PROFILE (subset exposed to other users)
// ─────────────────────────────────────────────────────────────────────────────

export interface PublicProfile {
  uid: string;
  displayName: string;
  handle: string;
  photoURL: string | null;
  plan: PlanId;
  stats: Pick<UserStats, 'totalGenerations' | 'totalFollowers' | 'totalLikes'>;
  streak: Pick<UserStreak, 'current' | 'longest'>;
  isFollowedByMe?: boolean;
}
