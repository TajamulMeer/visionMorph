/**
 * AI Generation-related TypeScript types
 */

import type { Resolution } from './user';

// ─────────────────────────────────────────────────────────────────────────────
// GENERATION STATUS LIFECYCLE
// queued → processing → complete | failed | cancelled
// ─────────────────────────────────────────────────────────────────────────────

export type GenerationStatus =
  | 'queued'
  | 'processing'
  | 'face_analysis'
  | 'style_transfer'
  | 'enhancement'
  | 'upscaling'
  | 'complete'
  | 'failed'
  | 'cancelled';

export type GenerationType = 'photo' | 'video' | 'avatar' | 'reel';
export type AIProvider = 'replicate' | 'stability' | 'runway' | 'kling' | 'openai';
export type QueuePriority = 'priority' | 'standard';

// ─────────────────────────────────────────────────────────────────────────────
// TEMPLATE
// ─────────────────────────────────────────────────────────────────────────────

export type TemplateCategory =
  | 'fantasy'
  | 'anime'
  | 'luxury'
  | 'professional'
  | 'sci-fi'
  | 'viral'
  | 'romantic'
  | 'action'
  | 'historical'
  | 'funny'
  | 'video';

export interface Template {
  id: string;
  name: string;
  category: TemplateCategory;
  subcategory: string;
  isPremium: boolean;
  isFeatured: boolean;
  emoji: string;
  creditCost: number;
  aiProvider: AIProvider;
  modelId: string;
  promptTemplate: string;
  negativePrompt: string;
  defaultCreativity: number;   // 1–10
  defaultSimilarity: number;   // 1–10
  tags: readonly string[];
  sortOrder: number;
  type?: GenerationType;       // defaults to 'photo' if omitted
  usageCount?: number;
  rating?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// GENERATION JOB (created by client, processed by queue)
// ─────────────────────────────────────────────────────────────────────────────

export interface GenerationJob {
  id: string;
  userId: string;
  userPlan: string;

  type: GenerationType;
  template: Template;
  inputImageUrls: string[];    // Firebase Storage URLs (uploaded before queuing)

  prompt: GenerationPrompt;
  settings: GenerationSettings;

  status: GenerationStatus;
  progress: number;            // 0–100
  queuePriority: QueuePriority;
  queuePosition?: number;

  aiProvider: AIProvider;
  externalJobId?: string;      // Replicate prediction ID, RunwayML task ID, etc.

  result?: GenerationResult;
  error?: GenerationError;

  creditsCharged: number;
  processingStartedAt?: string;
  processingEndedAt?: string;
  processingDurationMs?: number;
  createdAt: string;
  updatedAt: string;
}

export interface GenerationPrompt {
  positive: string;            // User's custom prompt (appended to template)
  negative: string;            // Merged template + user negative prompts
  finalPrompt: string;         // Fully resolved prompt sent to AI
}

export interface GenerationSettings {
  creativity: number;          // 1–10 → mapped to guidance scale
  similarity: number;          // 1–10 → mapped to strength (denoising)
  resolution: Resolution;
  numOutputs: number;          // 1–4
  seed?: number;               // For reproducibility
}

// ─────────────────────────────────────────────────────────────────────────────
// GENERATION RESULT (stored in Firestore after completion)
// ─────────────────────────────────────────────────────────────────────────────

export interface GenerationResult {
  outputUrls: string[];        // CDN URLs for generated images/videos
  thumbnailUrl: string;        // First output, resized to 512px
  hdUrl?: string;              // Full HD output (watermarked for free tier)
  watermarkedUrl?: string;
  width: number;
  height: number;
  duration?: number;           // Seconds — for video outputs
  aiMetadata: AIMetadata;
}

export interface AIMetadata {
  provider: AIProvider;
  modelId: string;
  modelVersion?: string;
  seed?: number;
  guidanceScale?: number;
  numInferenceSteps?: number;
  strength?: number;
  actualPrompt: string;        // What was actually sent to AI (for debugging)
}

export interface GenerationError {
  code: string;
  message: string;
  provider?: AIProvider;
  retryable: boolean;
  attemptNumber: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// FIRESTORE GENERATION DOCUMENT
// ─────────────────────────────────────────────────────────────────────────────

export interface GenerationDocument {
  id: string;
  userId: string;
  type: GenerationType;
  status: GenerationStatus;

  inputImageUrl: string;
  outputImageUrl?: string;
  outputVideoUrl?: string;
  thumbnailUrl?: string;
  hdUrl?: string;

  style: {
    id: string;
    name: string;
    category: TemplateCategory;
    isPremium: boolean;
  };

  prompt: GenerationPrompt;
  settings: GenerationSettings;

  aiProvider: AIProvider;
  processingTimeMs?: number;
  creditsUsed: number;

  isPublic: boolean;
  likes: number;
  shares: number;
  comments: number;

  tags: string[];

  createdAt: string;
  updatedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// API REQUEST/RESPONSE TYPES
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateGenerationRequest {
  templateId: string;
  inputImageBase64?: string;   // For direct upload (small images)
  inputImageUrl?: string;      // For pre-uploaded (Firebase Storage)
  prompt?: string;             // User's custom additional prompt
  negativePrompt?: string;
  creativity?: number;
  similarity?: number;
  resolution?: Resolution;
  numOutputs?: number;
  seed?: number;
  isPublic?: boolean;
}

export interface CreateGenerationResponse {
  generationId: string;
  queuePosition: number;
  estimatedWaitSeconds: number;
  creditsCharged: number;
  creditsRemaining: number;
}

export interface GenerationStatusResponse {
  id: string;
  status: GenerationStatus;
  progress: number;
  queuePosition?: number;
  estimatedRemainingSeconds?: number;
  result?: GenerationResult;
  error?: GenerationError;
}

// ─────────────────────────────────────────────────────────────────────────────
// UPLOAD
// ─────────────────────────────────────────────────────────────────────────────

export interface UploadUrlRequest {
  filename: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/heic' | 'image/webp';
  fileSizeBytes: number;
}

export interface UploadUrlResponse {
  uploadUrl: string;           // Signed Firebase Storage upload URL
  downloadUrl: string;         // Public CDN URL after upload
  expiresAt: string;
}
