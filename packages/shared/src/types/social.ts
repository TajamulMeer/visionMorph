/**
 * Social features TypeScript types
 */

import type { GenerationDocument } from './generation';
import type { PublicProfile } from './user';

// ─────────────────────────────────────────────────────────────────────────────
// SOCIAL GRAPH
// ─────────────────────────────────────────────────────────────────────────────

export interface Follow {
  id: string;
  followerId: string;
  followingId: string;
  createdAt: string;
}

export interface Like {
  id: string;
  userId: string;
  generationId: string;
  createdAt: string;
}

export interface Comment {
  id: string;
  userId: string;
  generationId: string;
  text: string;
  likes: number;
  isLikedByMe?: boolean;
  user?: PublicProfile;
  createdAt: string;
  updatedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// GALLERY / FEED
// ─────────────────────────────────────────────────────────────────────────────

export interface GalleryItem extends GenerationDocument {
  user: PublicProfile;
  isLikedByMe: boolean;
  isSavedByMe: boolean;
}

export type FeedType = 'trending' | 'following' | 'new' | 'featured';

export interface GalleryFeedRequest {
  type: FeedType;
  category?: string;
  cursor?: string;        // For pagination (last document ID)
  limit?: number;
}

export interface GalleryFeedResponse {
  items: GalleryItem[];
  nextCursor?: string;
  hasMore: boolean;
  total?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATIONS
// ─────────────────────────────────────────────────────────────────────────────

export type NotificationType =
  | 'generation_complete'
  | 'generation_failed'
  | 'new_follower'
  | 'like'
  | 'comment'
  | 'mention'
  | 'trial_ending'
  | 'subscription_renewed'
  | 'subscription_failed'
  | 'daily_streak'
  | 'new_template'
  | 'referral_joined'
  | 'credits_low'
  | 'system';

export interface AppNotification {
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  imageUrl?: string;
  deepLink?: string;      // expo-router path e.g. '/generate/result?id=xxx'
  data?: Record<string, string>;
  isRead: boolean;
  createdAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// REFERRAL
// ─────────────────────────────────────────────────────────────────────────────

export interface ReferralRecord {
  id: string;
  referrerUid: string;
  referredUid: string;
  referralCode: string;
  status: 'pending' | 'credited';   // credited after referred user subscribes
  creditsAwarded: number;
  createdAt: string;
  creditedAt?: string;
}

export interface ReferralStats {
  totalReferrals: number;
  pendingReferrals: number;
  creditedReferrals: number;
  totalCreditsEarned: number;
  code: string;
  shareUrl: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// CHALLENGE
// ─────────────────────────────────────────────────────────────────────────────

export interface DailyChallenge {
  id: string;
  date: string;              // YYYY-MM-DD
  title: string;
  description: string;
  emoji: string;
  templateId: string;
  creditsReward: number;
  participants: number;
  submissions: GalleryItem[];
  userHasSubmitted?: boolean;
  expiresAt: string;
}
