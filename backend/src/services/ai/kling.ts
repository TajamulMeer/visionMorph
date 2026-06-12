/**
 * Kling AI Provider — backend/src/services/ai/kling.ts
 *
 * Kling AI (by Kuaishou) — used for:
 *   - High-quality AI photo portraits (Kling Image)
 *   - Cinematic short-form videos (Kling Video)
 *   - AI Hug / interaction videos (viral use case)
 *
 * Accessed via the official API or proxied through Replicate.
 * Kling produces significantly higher-quality videos for face-based
 * content than RunwayML Gen-3 (slower but higher quality).
 *
 * API docs: https://docs.klingai.com/
 */

import axios, { type AxiosInstance, type AxiosError } from 'axios';
import jwt from 'jsonwebtoken';
import { logger } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT + JWT AUTH
// Kling uses HMAC JWT for authentication (not Bearer tokens)
// ─────────────────────────────────────────────────────────────────────────────

const KLING_BASE_URL = 'https://api.klingai.com';

function generateKlingJwt(): string {
  const accessKey  = process.env.KLING_ACCESS_KEY;
  const secretKey  = process.env.KLING_SECRET_KEY;

  if (!accessKey || !secretKey) {
    throw new Error('KLING_ACCESS_KEY and KLING_SECRET_KEY must be set.');
  }

  const payload = {
    iss: accessKey,
    exp: Math.floor(Date.now() / 1000) + 1800,   // 30 min expiry
    nbf: Math.floor(Date.now() / 1000) - 5,       // Valid 5s ago (clock skew)
  };

  return jwt.sign(payload, secretKey, { algorithm: 'HS256', header: { alg: 'HS256', typ: 'JWT' } });
}

function createKlingClient(): AxiosInstance {
  // Validate keys are present before returning client
  if (!process.env.KLING_ACCESS_KEY) throw new Error('KLING_ACCESS_KEY not set.');

  return axios.create({
    baseURL: KLING_BASE_URL,
    timeout: 60_000,
    headers: { 'Content-Type': 'application/json' },
  });
}

let _client: AxiosInstance | null = null;
function getClient(): AxiosInstance {
  if (!_client) _client = createKlingClient();
  // Refresh JWT on every request (JWTs expire after 30 min)
  _client.defaults.headers.common['Authorization'] = `Bearer ${generateKlingJwt()}`;
  return _client;
}

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export type KlingTaskStatus =
  | 'submitted'
  | 'processing'
  | 'succeed'
  | 'failed';

export interface KlingTaskResult {
  taskId:      string;
  status:      KlingTaskStatus;
  outputUrls?: string[];
  error?:      string;
}

export interface KlingImageGenerationInput {
  prompt:          string;
  negativePrompt?: string;
  imageUrl?:       string;
  referenceUrl?:   string;    // Second reference image (for hug/interaction)
  aspectRatio?:    '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
  numImages?:      number;
  seed?:           number;
}

export interface KlingVideoGenerationInput {
  prompt:          string;
  negativePrompt?: string;
  imageUrl?:       string;
  referenceUrl?:   string;    // Second person for interaction videos
  duration?:       5 | 10;
  aspectRatio?:    '1:1' | '16:9' | '9:16';
  mode?:           'std' | 'pro';  // std = faster, pro = higher quality
  seed?:           number;
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE IMAGE GENERATION TASK
// ─────────────────────────────────────────────────────────────────────────────

export async function createImageTask(
  input: KlingImageGenerationInput,
): Promise<KlingTaskResult> {
  const client = getClient();

  const body: Record<string, unknown> = {
    model_name:       'kling-v1-6',
    prompt:           input.prompt,
    negative_prompt:  input.negativePrompt ?? '',
    aspect_ratio:     input.aspectRatio ?? '1:1',
    n:                input.numImages ?? 1,
    ...(input.seed != null ? { seed: input.seed } : {}),
  };

  if (input.imageUrl) {
    body['image'] = input.imageUrl;
    body['image_fidelity'] = 0.5;
  }
  if (input.referenceUrl) {
    body['reference_image'] = input.referenceUrl;
    body['reference_fidelity'] = 0.5;
  }

  try {
    const res = await client.post<{
      code: number;
      message: string;
      data: { task_id: string; task_status: string };
    }>('/v1/images/generations', body);

    if (res.data.code !== 0) {
      throw new Error(res.data.message ?? 'Kling image task creation failed');
    }

    return {
      taskId: res.data.data.task_id,
      status: res.data.data.task_status as KlingTaskStatus,
    };
  } catch (err) {
    _handleKlingError(err as AxiosError, 'create image task');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE VIDEO GENERATION TASK (hug / interaction / scene)
// ─────────────────────────────────────────────────────────────────────────────

export async function createVideoTask(
  input: KlingVideoGenerationInput,
): Promise<KlingTaskResult> {
  const client = getClient();

  const body: Record<string, unknown> = {
    model_name:      'kling-v1-6',
    prompt:          input.prompt,
    negative_prompt: input.negativePrompt ?? 'blurry, low quality, watermark',
    duration:        String(input.duration ?? 5),
    aspect_ratio:    input.aspectRatio ?? '9:16',
    mode:            input.mode ?? 'std',
    ...(input.seed != null ? { seed: input.seed } : {}),
  };

  // Image-to-video uses start frame
  if (input.imageUrl) {
    body['image'] = input.imageUrl;
  }

  // Second person for interaction videos (hugs, dances)
  if (input.referenceUrl) {
    body['reference_image'] = input.referenceUrl;
  }

  try {
    const res = await client.post<{
      code: number;
      message: string;
      data: { task_id: string; task_status: string };
    }>('/v1/videos/image2video', body);

    if (res.data.code !== 0) {
      throw new Error(res.data.message);
    }

    logger.info('Kling video task created', { taskId: res.data.data.task_id });
    return {
      taskId: res.data.data.task_id,
      status: res.data.data.task_status as KlingTaskStatus,
    };
  } catch (err) {
    _handleKlingError(err as AxiosError, 'create video task');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET TASK STATUS
// ─────────────────────────────────────────────────────────────────────────────

export async function getKlingTaskStatus(
  taskId:    string,
  taskType:  'image' | 'video' = 'video',
): Promise<KlingTaskResult> {
  const client   = getClient();
  const endpoint = taskType === 'image'
    ? `/v1/images/generations/${taskId}`
    : `/v1/videos/image2video/${taskId}`;

  try {
    const res = await client.get<{
      code:    number;
      message: string;
      data: {
        task_id:     string;
        task_status: string;
        task_result?: {
          images?: Array<{ url: string }>;
          videos?: Array<{ url: string }>;
        };
        task_status_msg?: string;
      };
    }>(endpoint);

    if (res.data.code !== 0) throw new Error(res.data.message);

    const d       = res.data.data;
    const images  = d.task_result?.images?.map((i) => i.url) ?? [];
    const videos  = d.task_result?.videos?.map((v) => v.url) ?? [];
    const outputs = taskType === 'image' ? images : videos;

    return {
      taskId:     d.task_id,
      status:     d.task_status as KlingTaskStatus,
      outputUrls: outputs.length > 0 ? outputs : undefined,
      error:      d.task_status === 'failed' ? (d.task_status_msg ?? 'Task failed') : undefined,
    };
  } catch (err) {
    _handleKlingError(err as AxiosError, `get task status ${taskId}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POLL UNTIL COMPLETE
// Kling video tasks typically complete in 2–8 minutes
// ─────────────────────────────────────────────────────────────────────────────

export async function pollKlingUntilComplete(
  taskId:   string,
  taskType: 'image' | 'video' = 'video',
  opts?: {
    timeoutMs?:  number;
    signal?:     AbortSignal;
    onProgress?: (progress: number) => void;
  },
): Promise<KlingTaskResult> {
  const {
    timeoutMs  = taskType === 'video' ? 480_000 : 120_000,
    signal,
    onProgress,
  } = opts ?? {};

  const deadline = Date.now() + timeoutMs;
  let   interval = taskType === 'video' ? 15_000 : 5_000;
  let   attempts = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new AppError('GENERATION_TIMEOUT', 'Generation was cancelled.', 499);
    }

    const result = await getKlingTaskStatus(taskId, taskType);

    if (result.status === 'succeed') {
      onProgress?.(100);
      return result;
    }

    if (result.status === 'failed') {
      throw new AppError(
        'GENERATION_AI_PROVIDER_ERROR',
        result.error ?? 'Kling AI generation failed.',
        500,
        { taskId },
      );
    }

    attempts++;
    onProgress?.(Math.min(80, 10 + attempts * 8));

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, interval);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Aborted')); });
    });

    interval = Math.min(interval * 1.1, 20_000);
  }

  throw new AppError('GENERATION_TIMEOUT', 'Kling AI generation timed out.', 504, { taskId });
}

// ─────────────────────────────────────────────────────────────────────────────
// ERROR HANDLER
// ─────────────────────────────────────────────────────────────────────────────

function _handleKlingError(err: AxiosError | Error, context: string): never {
  const axiosErr = err as AxiosError<Record<string, unknown>>;
  const status   = axiosErr.response?.status ?? 0;
  const message  = (axiosErr.response?.data?.['message'] as string | undefined)
    ?? axiosErr.message
    ?? 'Unknown Kling AI error';

  logger.error(`Kling AI error: ${context}`, { status, message });

  if (status === 401) throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'Kling AI authentication failed.', 503);
  if (status === 429) throw new AppError('RATE_LIMIT_EXCEEDED', 'Kling AI rate limit reached.', 503);
  if (status === 422) throw new AppError('VALIDATION_ERROR', `Invalid Kling parameters: ${message}`, 422);

  throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'Kling AI service temporarily unavailable.', 503, { status });
}
