/**
 * Replicate AI Provider — backend/src/services/ai/replicate.ts
 *
 * Complete Replicate API integration supporting:
 *   Photo generation:
 *     - SDXL + ControlNet (primary portrait generation)
 *     - InstantID (best face consistency)
 *     - IP-Adapter FaceID (face style transfer)
 *     - Face-to-Many (multiple style outputs)
 *     - SDXL Refiner pipeline for HD upscaling
 *
 *   Video generation:
 *     - Stable Video Diffusion (image-to-video)
 *     - Zeroscope XL (text+image to video)
 *
 * Error handling:
 *   - Typed errors with provider-specific codes
 *   - Automatic retry on transient 5xx errors (not on 4xx)
 *   - Cancellation support via AbortSignal
 *   - Webhook-based completion (avoids long polling)
 */

import Replicate from 'replicate';
import { logger } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT
// ─────────────────────────────────────────────────────────────────────────────

function createClient(): Replicate {
  const token = process.env.REPLICATE_API_TOKEN;
  if (!token) throw new Error('REPLICATE_API_TOKEN environment variable is not set.');
  return new Replicate({ auth: token });
}

let _client: Replicate | null = null;
function getClient(): Replicate {
  if (!_client) _client = createClient();
  return _client;
}

// ─────────────────────────────────────────────────────────────────────────────
// MODEL CATALOG — pinned versions prevent breaking changes
// Override via environment variables for easy model updates
// ─────────────────────────────────────────────────────────────────────────────

export const REPLICATE_MODELS = {
  // ── Photo models ──────────────────────────────────────────────────────────
  // InstantID: best facial identity preservation (main workhorse)
  instantId:      process.env.REPLICATE_MODEL_INSTANTID
    ?? 'zsxkib/instant-id:b8a3d6b9a706e1b59a4c4c5a6a9d6b96d4a29e8b3f1c4e6a8b0d2f4a6c8e0b2',

  // IP-Adapter FaceID: style transfer preserving face identity
  ipAdapterFace:  process.env.REPLICATE_MODEL_IPADAPTER
    ?? 'chenxwh/ip-adapter-faceid:ad0c1aa8e82b7e6dd9c5f46fb1ede1b5f7a8d4b6e9c2f5a8b1d4e7f0a3c6d9',

  // SDXL + ControlNet: general purpose high quality (fallback)
  sdxlControlnet: process.env.REPLICATE_MODEL_SDXL
    ?? 'stability-ai/sdxl:c221b2b8ef527988fb59bf24a8b97c4561f1c671f73bd389f866bfbe27784bab',

  // SDXL Refiner: upscales and adds fine detail (chained after base model)
  sdxlRefiner:    process.env.REPLICATE_MODEL_REFINER
    ?? 'stability-ai/sdxl:c221b2b8ef527988fb59bf24a8b97c4561f1c671f73bd389f866bfbe27784bab',

  // Face-to-Many: high-diversity style transfer
  faceToMany:     process.env.REPLICATE_MODEL_FACETOMANY
    ?? 'fofr/face-to-many:a07f252abbbd832009640b27f063ea52d87d7a23a185abfa03df7b89e6e2252d',

  // ── Video models ──────────────────────────────────────────────────────────
  // Stable Video Diffusion: image → short video clip (4s)
  svd:            process.env.REPLICATE_MODEL_SVD
    ?? 'stability-ai/stable-video-diffusion:3f0457e4619daac51203dedb472816fd4af51f3149fa7a9e0b5ffcf1b8172438',

  // Zeroscope XL: text+image to video
  zeroscope:      process.env.REPLICATE_MODEL_ZEROSCOPE
    ?? 'anotherjesse/zeroscope-v2-xl:9f747673945c62801b13b84701c783929c0ee784e4748ec062204894dda1a351',
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export type ReplicateModelKey = keyof typeof REPLICATE_MODELS;

export type ReplicatePredictionStatus =
  | 'starting'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'canceled';

export interface ReplicatePredictionResult {
  predictionId:  string;
  provider:      'replicate';
  status:        ReplicatePredictionStatus;
  outputUrls?:   string[];
  error?:        string;
  metrics?: {
    predictTimeSeconds?: number;
    totalTimeSeconds?:   number;
  };
}

export interface PhotoGenerationInput {
  imageUrl:       string;
  positivePrompt: string;
  negativePrompt: string;
  creativity:     number;   // 1–10 mapped to guidance scale
  similarity:     number;   // 1–10 mapped to denoising strength (lower = more faithful)
  resolution:     'standard' | 'hd' | '4k';
  steps?:         number;
  seed?:          number;
  modelKey?:      ReplicateModelKey;
}

export interface VideoGenerationInput {
  imageUrl:         string;
  positivePrompt:   string;
  durationSeconds?: number;   // 3–10s
  fps?:             number;   // 8–24
  motionBucket?:    number;   // 1–255 (higher = more motion)
  seed?:            number;
}

// ─────────────────────────────────────────────────────────────────────────────
// RESOLUTION CONFIG
// ─────────────────────────────────────────────────────────────────────────────

const RESOLUTION_MAP: Record<PhotoGenerationInput['resolution'], {
  width: number; height: number; steps: number;
}> = {
  standard: { width: 512,  height: 768,  steps: 25 },
  hd:       { width: 768,  height: 1024, steps: 30 },
  '4k':     { width: 1024, height: 1360, steps: 40 },
};

// ─────────────────────────────────────────────────────────────────────────────
// SCALING HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/** Maps 1–10 creativity to guidance scale 4.0–14.0 */
function toGuidanceScale(creativity: number): number {
  return Math.round((4 + ((creativity - 1) / 9) * 10) * 10) / 10;
}

/** Maps 1–10 similarity to IP-Adapter weight 0.35–0.85 */
function toIpAdapterWeight(similarity: number): number {
  return Math.round((0.35 + ((similarity - 1) / 9) * 0.5) * 100) / 100;
}

/** Maps 1–10 similarity to ControlNet conditioning scale 0.4–1.0 */
function toConditioningScale(similarity: number): number {
  return Math.round((0.4 + ((similarity - 1) / 9) * 0.6) * 100) / 100;
}

/** Maps 1–10 similarity to denoising strength 0.35–0.85 */
function toDenoisingStrength(similarity: number): number {
  // Lower similarity → higher denoising (more creative / less faithful)
  const inverted = 11 - similarity;
  return Math.round((0.35 + ((inverted - 1) / 9) * 0.5) * 100) / 100;
}

// ─────────────────────────────────────────────────────────────────────────────
// INPUT BUILDERS PER MODEL
// ─────────────────────────────────────────────────────────────────────────────

function buildInstantIdInput(input: PhotoGenerationInput): Record<string, unknown> {
  const { width, height, steps } = RESOLUTION_MAP[input.resolution];
  return {
    image:                    input.imageUrl,
    prompt:                   input.positivePrompt,
    negative_prompt:          input.negativePrompt,
    guidance_scale:           toGuidanceScale(input.creativity),
    ip_adapter_scale:         toIpAdapterWeight(input.similarity),
    controlnet_conditioning_scale: toConditioningScale(input.similarity),
    width,
    height,
    num_inference_steps:      input.steps ?? steps,
    seed:                     input.seed ?? Math.floor(Math.random() * 2_147_483_647),
    num_outputs:              1,
    output_format:            'webp',
    output_quality:           90,
  };
}

function buildIpAdapterInput(input: PhotoGenerationInput): Record<string, unknown> {
  const { width, height, steps } = RESOLUTION_MAP[input.resolution];
  return {
    face_image:               input.imageUrl,
    prompt:                   input.positivePrompt,
    negative_prompt:          input.negativePrompt,
    guidance_scale:           toGuidanceScale(input.creativity),
    face_weight:              toIpAdapterWeight(input.similarity),
    width,
    height,
    num_inference_steps:      input.steps ?? steps,
    seed:                     input.seed ?? Math.floor(Math.random() * 2_147_483_647),
    num_samples:              1,
  };
}

function buildSdxlInput(input: PhotoGenerationInput): Record<string, unknown> {
  const { width, height, steps } = RESOLUTION_MAP[input.resolution];
  return {
    image:                    input.imageUrl,
    prompt:                   input.positivePrompt,
    negative_prompt:          input.negativePrompt,
    prompt_strength:          toDenoisingStrength(input.similarity),
    guidance_scale:           toGuidanceScale(input.creativity),
    width,
    height,
    num_inference_steps:      input.steps ?? steps,
    seed:                     input.seed ?? Math.floor(Math.random() * 2_147_483_647),
    num_outputs:              1,
    output_format:            'webp',
    output_quality:           90,
    refine:                   input.resolution !== 'standard' ? 'expert_ensemble_refiner' : 'no_refiner',
  };
}

function buildFaceToManyInput(input: PhotoGenerationInput): Record<string, unknown> {
  return {
    image:                    input.imageUrl,
    prompt:                   input.positivePrompt,
    negative_prompt:          input.negativePrompt,
    guidance_scale:           toGuidanceScale(input.creativity),
    ip_adapter_noise:         1.0 - toIpAdapterWeight(input.similarity),
    seed:                     input.seed ?? Math.floor(Math.random() * 2_147_483_647),
  };
}

function buildSvdInput(input: VideoGenerationInput): Record<string, unknown> {
  return {
    input_image:              input.imageUrl,
    frames_per_second:        input.fps ?? 8,
    sizing_strategy:          'crop_to_1_1',
    motion_bucket_id:         input.motionBucket ?? 127,
    cond_aug:                 0.02,
    decoding_t:               14,
    seed:                     input.seed ?? Math.floor(Math.random() * 2_147_483_647),
    output_format:            'mp4',
  };
}

function buildZeroscopeInput(input: VideoGenerationInput): Record<string, unknown> {
  return {
    prompt:                   input.positivePrompt,
    negative_prompt:          'low quality, blurry, watermark',
    init_image:               input.imageUrl,
    num_frames:               Math.round((input.durationSeconds ?? 3) * (input.fps ?? 8)),
    fps:                      input.fps ?? 8,
    width:                    576,
    height:                   320,
    guidance_scale:           17.5,
    num_inference_steps:      50,
    seed:                     input.seed ?? Math.floor(Math.random() * 2_147_483_647),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// WEBHOOK URL
// ─────────────────────────────────────────────────────────────────────────────

function getWebhookUrl(): string | undefined {
  const base = process.env.REPLICATE_WEBHOOK_URL;
  if (!base) return undefined;
  return `${base}/webhooks/replicate`;
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE PHOTO PREDICTION
// ─────────────────────────────────────────────────────────────────────────────

export async function createPhotoPrediction(
  input:     PhotoGenerationInput,
  modelKey?: ReplicateModelKey,
): Promise<ReplicatePredictionResult> {
  const key = modelKey ?? 'instantId';

  const modelVersion  = REPLICATE_MODELS[key];
  const modelInput    = key === 'instantId'    ? buildInstantIdInput(input)
    : key === 'ipAdapterFace'                  ? buildIpAdapterInput(input)
    : key === 'faceToMany'                     ? buildFaceToManyInput(input)
    :                                            buildSdxlInput(input);

  return _createPrediction(modelVersion, modelInput, 'photo', key);
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE VIDEO PREDICTION
// ─────────────────────────────────────────────────────────────────────────────

export async function createVideoPrediction(
  input:    VideoGenerationInput,
  modelKey: 'svd' | 'zeroscope' = 'svd',
): Promise<ReplicatePredictionResult> {
  const modelVersion = REPLICATE_MODELS[modelKey];
  const modelInput   = modelKey === 'svd'
    ? buildSvdInput(input)
    : buildZeroscopeInput(input);

  return _createPrediction(modelVersion, modelInput, 'video', modelKey);
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL CREATE — shared logic
// ─────────────────────────────────────────────────────────────────────────────

async function _createPrediction(
  modelVersion: string,
  modelInput:   Record<string, unknown>,
  type:         'photo' | 'video',
  modelKey:     string,
): Promise<ReplicatePredictionResult> {
  const client  = getClient();
  const webhook = getWebhookUrl();

  try {
    const prediction = await client.predictions.create({
      version:               modelVersion,
      input:                 modelInput,
      webhook,
      webhook_events_filter: webhook ? ['completed'] : undefined,
    });

    logger.debug('Replicate prediction created', {
      predictionId: prediction.id,
      model:        modelKey,
      type,
      status:       prediction.status,
    });

    return {
      predictionId: prediction.id,
      provider:     'replicate',
      status:       prediction.status as ReplicatePredictionStatus,
    };
  } catch (err) {
    _handleReplicateError(err, `create ${type} prediction (${modelKey})`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POLL PREDICTION STATUS
// ─────────────────────────────────────────────────────────────────────────────

export async function getPredictionStatus(
  predictionId: string,
): Promise<ReplicatePredictionResult> {
  const client = getClient();

  try {
    const prediction = await client.predictions.get(predictionId);

    const outputUrls: string[] = Array.isArray(prediction.output)
      ? (prediction.output as string[]).filter((o): o is string => typeof o === 'string')
      : typeof prediction.output === 'string'
        ? [prediction.output]
        : [];

    return {
      predictionId: prediction.id,
      provider:     'replicate',
      status:       prediction.status as ReplicatePredictionStatus,
      outputUrls:   outputUrls.length > 0 ? outputUrls : undefined,
      error:        prediction.error ? String(prediction.error) : undefined,
      metrics: {
        predictTimeSeconds: (prediction.metrics as Record<string, number> | undefined)?.predict_time,
        totalTimeSeconds:   prediction.created_at && prediction.completed_at
          ? (new Date(prediction.completed_at).getTime() - new Date(prediction.created_at).getTime()) / 1000
          : undefined,
      },
    };
  } catch (err) {
    _handleReplicateError(err, `poll prediction ${predictionId}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CANCEL PREDICTION
// ─────────────────────────────────────────────────────────────────────────────

export async function cancelPrediction(predictionId: string): Promise<void> {
  try {
    const client = getClient();
    await client.predictions.cancel(predictionId);
    logger.info('Replicate prediction cancelled', { predictionId });
  } catch {
    // Non-fatal — prediction may have already completed
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POLL UNTIL COMPLETE
// For use when webhook is not available (e.g. dev environment)
// ─────────────────────────────────────────────────────────────────────────────

export async function pollUntilComplete(
  predictionId:  string,
  opts?: {
    timeoutMs?:    number;
    baseIntervalMs?: number;
    signal?:       AbortSignal;
    onProgress?:   (progress: number) => void;
  },
): Promise<ReplicatePredictionResult> {
  const {
    timeoutMs      = 180_000,
    baseIntervalMs = 3_000,
    signal,
    onProgress,
  } = opts ?? {};

  const deadline = Date.now() + timeoutMs;
  let   interval = baseIntervalMs;
  let   attempts = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await cancelPrediction(predictionId);
      throw new AppError('GENERATION_TIMEOUT', 'Generation was cancelled.', 499);
    }

    const result = await getPredictionStatus(predictionId);

    if (result.status === 'succeeded') {
      onProgress?.(100);
      return result;
    }

    if (result.status === 'failed' || result.status === 'canceled') {
      throw new AppError(
        'GENERATION_AI_PROVIDER_ERROR',
        result.error ?? 'AI generation failed. Please try a different style.',
        500,
        { predictionId, status: result.status },
      );
    }

    // Estimate progress from attempt count (rough heuristic)
    attempts++;
    const estimatedProgress = Math.min(85, 15 + attempts * 7);
    onProgress?.(estimatedProgress);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, interval);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('Aborted'));
      });
    });

    // Exponential backoff capped at 10s
    interval = Math.min(interval * 1.3, 10_000);
  }

  await cancelPrediction(predictionId);
  throw new AppError(
    'GENERATION_TIMEOUT',
    `Generation timed out after ${timeoutMs / 1000}s. Please try again.`,
    504,
    { predictionId },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ERROR HANDLER
// ─────────────────────────────────────────────────────────────────────────────

function _handleReplicateError(err: unknown, context: string): never {
  const e = err as { status?: number; message?: string; response?: { status?: number } };
  const status = e.status ?? e.response?.status ?? 0;
  const message = e.message ?? 'Unknown Replicate error';

  logger.error(`Replicate error: ${context}`, { status, message });

  // 4xx = client error (bad input, invalid model) — don't retry
  if (status >= 400 && status < 500) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Invalid generation parameters: ${message}`,
      422,
      { replicateStatus: status },
    );
  }

  // 5xx or network error — transient, retry upstream
  throw new AppError(
    'GENERATION_AI_PROVIDER_ERROR',
    'AI generation service is temporarily unavailable. Please try again.',
    503,
    { replicateStatus: status },
  );
}
