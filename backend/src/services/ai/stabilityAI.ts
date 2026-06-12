/**
 * Stability AI Provider — backend/src/services/ai/stabilityAI.ts
 *
 * Stability AI REST API integration (Stable Diffusion XL).
 * Used as primary provider for categories where InstantID is overkill,
 * and as the secondary failover when Replicate is degraded.
 *
 * Supports:
 *   - SDXL Image-to-Image (primary generation)
 *   - SDXL Upscaler (4x resolution boost)
 *   - SDXL Inpainting (background replacement)
 *
 * API docs: https://platform.stability.ai/docs/api-reference
 */

import axios, { type AxiosInstance, type AxiosError } from 'axios';
import FormData from 'form-data';
import { logger } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT
// ─────────────────────────────────────────────────────────────────────────────

const STABILITY_BASE_URL = 'https://api.stability.ai';
const API_VERSION        = 'v1';

function createStabilityClient(): AxiosInstance {
  const apiKey = process.env.STABILITY_AI_API_KEY;
  if (!apiKey) throw new Error('STABILITY_AI_API_KEY environment variable is not set.');

  return axios.create({
    baseURL:        `${STABILITY_BASE_URL}/${API_VERSION}`,
    timeout:        90_000,
    headers: {
      Authorization:  `Bearer ${apiKey}`,
      Accept:         'application/json',
    },
  });
}

let _client: AxiosInstance | null = null;
function getClient(): AxiosInstance {
  if (!_client) _client = createStabilityClient();
  return _client;
}

// ─────────────────────────────────────────────────────────────────────────────
// ENGINE IDs
// ─────────────────────────────────────────────────────────────────────────────

const ENGINES = {
  sdxl10:       process.env.STABILITY_ENGINE_SDXL    ?? 'stable-diffusion-xl-1024-v1-0',
  sdxlBeta:     'stable-diffusion-xl-beta-v2-2-2',
  sd16:         'stable-diffusion-v1-6',
  upscaler4x:   process.env.STABILITY_ENGINE_UPSCALE ?? 'esrgan-v1-x2plus',
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export interface StabilityGenerationInput {
  imageBase64?:    string;
  imageUrl?:       string;
  positivePrompt:  string;
  negativePrompt:  string;
  creativity:      number;   // 1–10
  similarity:      number;   // 1–10 → image strength
  resolution:      'standard' | 'hd' | '4k';
  steps?:          number;
  seed?:           number;
  stylePreset?:    StabilityStylePreset;
}

export type StabilityStylePreset =
  | 'photographic'
  | 'cinematic'
  | 'anime'
  | 'fantasy-art'
  | 'neon-punk'
  | 'digital-art'
  | 'enhance'
  | '3d-model'
  | 'isometric'
  | 'line-art'
  | 'pixel-art';

export interface StabilityGenerationResult {
  imageBase64: string;
  mimeType:    'image/png' | 'image/jpeg';
  seed:        number;
  finishReason: 'SUCCESS' | 'ERROR' | 'CONTENT_FILTERED';
}

// ─────────────────────────────────────────────────────────────────────────────
// RESOLUTION MAPPING
// Stability SDXL only supports specific dimension pairs
// ─────────────────────────────────────────────────────────────────────────────

const STABILITY_RESOLUTIONS: Record<StabilityGenerationInput['resolution'], {
  width: number; height: number;
}> = {
  standard: { width: 512,  height: 512  },
  hd:       { width: 768,  height: 1024 },
  '4k':     { width: 1024, height: 1024 },
};

// ─────────────────────────────────────────────────────────────────────────────
// SCALING HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function toCfgScale(creativity: number): number {
  // Maps 1–10 → 5.0–15.0 CFG scale
  return Math.round((5 + ((creativity - 1) / 9) * 10) * 10) / 10;
}

function toImageStrength(similarity: number): number {
  // Lower similarity = higher image strength (more faithful to input)
  const inverted = 11 - similarity;
  return Math.round((0.2 + ((inverted - 1) / 9) * 0.65) * 100) / 100;
}

// ─────────────────────────────────────────────────────────────────────────────
// FETCH IMAGE AS BASE64
// ─────────────────────────────────────────────────────────────────────────────

async function fetchImageBase64(imageUrl: string): Promise<string> {
  const response = await axios.get<ArrayBuffer>(imageUrl, {
    responseType: 'arraybuffer',
    timeout:      30_000,
  });
  return Buffer.from(response.data).toString('base64');
}

// ─────────────────────────────────────────────────────────────────────────────
// IMAGE-TO-IMAGE GENERATION
// ─────────────────────────────────────────────────────────────────────────────

export async function generateImageToImage(
  input: StabilityGenerationInput,
): Promise<StabilityGenerationResult> {
  const client     = getClient();
  const { width, height } = STABILITY_RESOLUTIONS[input.resolution];
  const engineId   = ENGINES.sdxl10;

  // Resolve image to base64
  const imageBase64 = input.imageBase64
    ?? await fetchImageBase64(input.imageUrl!);

  // Build multipart form
  const formData = new FormData();
  formData.append(
    'init_image',
    Buffer.from(imageBase64, 'base64'),
    { filename: 'input.png', contentType: 'image/png' },
  );
  formData.append('init_image_mode',  'IMAGE_STRENGTH');
  formData.append('image_strength',   String(toImageStrength(input.similarity)));
  formData.append('cfg_scale',        String(toCfgScale(input.creativity)));
  formData.append('width',            String(width));
  formData.append('height',           String(height));
  formData.append('steps',            String(input.steps ?? 30));
  formData.append('samples',          '1');
  if (input.seed != null) formData.append('seed', String(input.seed));
  if (input.stylePreset) formData.append('style_preset', input.stylePreset);

  // Text prompts
  formData.append('text_prompts[0][text]',   input.positivePrompt);
  formData.append('text_prompts[0][weight]', '1.0');
  formData.append('text_prompts[1][text]',   input.negativePrompt);
  formData.append('text_prompts[1][weight]', '-1.0');

  try {
    const response = await client.post<{
      artifacts: Array<{
        base64:       string;
        seed:         number;
        finishReason: 'SUCCESS' | 'ERROR' | 'CONTENT_FILTERED';
      }>;
    }>(
      `/generation/${engineId}/image-to-image`,
      formData,
      { headers: formData.getHeaders() },
    );

    const artifact = response.data.artifacts[0];
    if (!artifact) throw new Error('No output generated by Stability AI.');

    if (artifact.finishReason === 'CONTENT_FILTERED') {
      throw new AppError(
        'GENERATION_IMAGE_NSFW',
        'This generation was blocked by content filters. Please adjust your prompt.',
        422,
      );
    }

    logger.debug('Stability AI generation succeeded', {
      engine: engineId,
      seed:   artifact.seed,
    });

    return {
      imageBase64:  artifact.base64,
      mimeType:     'image/png',
      seed:         artifact.seed,
      finishReason: artifact.finishReason,
    };
  } catch (err) {
    _handleStabilityError(err as AxiosError, 'image-to-image');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// UPSCALE IMAGE (4× resolution)
// ─────────────────────────────────────────────────────────────────────────────

export async function upscaleImage(
  imageBase64: string,
  targetWidth: number = 1024,
): Promise<string> {
  const client     = getClient();
  const formData   = new FormData();

  formData.append(
    'image',
    Buffer.from(imageBase64, 'base64'),
    { filename: 'input.png', contentType: 'image/png' },
  );
  formData.append('width', String(targetWidth));

  try {
    const response = await client.post<{
      artifacts: Array<{ base64: string; finishReason: string }>;
    }>(
      `/generation/${ENGINES.upscaler4x}/image-to-image/upscale`,
      formData,
      { headers: formData.getHeaders() },
    );

    const artifact = response.data.artifacts[0];
    if (!artifact?.base64) throw new Error('No upscaled image returned.');
    return artifact.base64;
  } catch (err) {
    _handleStabilityError(err as AxiosError, 'upscale');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TEXT-TO-IMAGE (for non-face styles like backgrounds, art)
// ─────────────────────────────────────────────────────────────────────────────

export async function generateTextToImage(params: {
  positivePrompt: string;
  negativePrompt: string;
  creativity:     number;
  resolution:     'standard' | 'hd' | '4k';
  steps?:         number;
  seed?:          number;
  stylePreset?:   StabilityStylePreset;
}): Promise<StabilityGenerationResult> {
  const client              = getClient();
  const { width, height }   = STABILITY_RESOLUTIONS[params.resolution];
  const engineId            = ENGINES.sdxl10;

  const body = {
    text_prompts: [
      { text: params.positivePrompt, weight: 1.0  },
      { text: params.negativePrompt, weight: -1.0 },
    ],
    cfg_scale:    toCfgScale(params.creativity),
    width,
    height,
    steps:        params.steps ?? 30,
    samples:      1,
    ...(params.seed     != null ? { seed:         params.seed         } : {}),
    ...(params.stylePreset     ? { style_preset: params.stylePreset   } : {}),
  };

  try {
    const response = await client.post<{
      artifacts: Array<{ base64: string; seed: number; finishReason: 'SUCCESS' | 'ERROR' | 'CONTENT_FILTERED' }>;
    }>(
      `/generation/${engineId}/text-to-image`,
      body,
    );

    const artifact = response.data.artifacts[0];
    if (!artifact) throw new Error('No output from Stability AI.');

    if (artifact.finishReason === 'CONTENT_FILTERED') {
      throw new AppError('GENERATION_IMAGE_NSFW', 'Content filtered by Stability AI.', 422);
    }

    return { imageBase64: artifact.base64, mimeType: 'image/png', seed: artifact.seed, finishReason: artifact.finishReason };
  } catch (err) {
    _handleStabilityError(err as AxiosError, 'text-to-image');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// API BALANCE CHECK
// ─────────────────────────────────────────────────────────────────────────────

export async function getAccountBalance(): Promise<{ credits: number }> {
  const client = getClient();
  try {
    const res = await client.get<{ credits: number }>('/user/balance');
    return { credits: res.data.credits };
  } catch {
    return { credits: 0 };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ERROR HANDLER
// ─────────────────────────────────────────────────────────────────────────────

function _handleStabilityError(err: AxiosError, context: string): never {
  const status  = err.response?.status ?? 0;
  const message = (err.response?.data as Record<string,string> | undefined)?.message
    ?? err.message
    ?? 'Unknown Stability AI error';

  logger.error(`Stability AI error: ${context}`, { status, message });

  if (status === 401) {
    throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'Stability AI authentication failed.', 503);
  }
  if (status === 402) {
    throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'Stability AI credits exhausted.', 503);
  }
  if (status === 422) {
    throw new AppError('VALIDATION_ERROR', `Invalid generation request: ${message}`, 422);
  }
  if (status === 429) {
    throw new AppError('RATE_LIMIT_EXCEEDED', 'Stability AI rate limit reached. Please try again shortly.', 503);
  }

  throw new AppError(
    'GENERATION_AI_PROVIDER_ERROR',
    'AI generation service temporarily unavailable. Please try again.',
    503,
    { stabilityStatus: status },
  );
}
