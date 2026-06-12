/**
 * RunwayML Provider — backend/src/services/ai/runway.ts
 *
 * RunwayML Gen-3 Alpha Turbo API for video generation.
 * Supports:
 *   - Image-to-Video (primary use case: transform photo → video)
 *   - Text-to-Video (background/scene generation)
 *   - Motion intensity control
 *
 * Gen-3 Alpha Turbo produces 5–10s clips at 24fps.
 * Processing time: typically 90–180 seconds.
 *
 * API docs: https://docs.dev.runwayml.com/
 */

import axios, { type AxiosInstance, type AxiosError } from 'axios';
import { logger } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT
// ─────────────────────────────────────────────────────────────────────────────

const RUNWAY_BASE_URL = 'https://api.dev.runwayml.com/v1';

function createRunwayClient(): AxiosInstance {
  const apiKey = process.env.RUNWAYML_API_KEY;
  if (!apiKey) throw new Error('RUNWAYML_API_KEY environment variable is not set.');

  return axios.create({
    baseURL: RUNWAY_BASE_URL,
    timeout: 60_000,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Runway-Version': '2024-11-06',
    },
  });
}

let _client: AxiosInstance | null = null;
function getClient(): AxiosInstance {
  if (!_client) _client = createRunwayClient();
  return _client;
}

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export type RunwayTaskStatus =
  | 'PENDING'
  | 'THROTTLED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED';

export interface RunwayTaskResult {
  taskId:     string;
  status:     RunwayTaskStatus;
  outputUrl?: string;
  error?:     string;
  progress?:  number;
}

export interface RunwayImageToVideoInput {
  /** URL of the source image */
  imageUrl:         string;
  /** Text description of the desired motion/scene */
  motionPrompt:     string;
  /** Duration in seconds — 5 or 10 */
  durationSeconds?: 5 | 10;
  /** Watermark suppression */
  watermark?:       boolean;
  /** Seed for reproducibility */
  seed?:            number;
}

export interface RunwayTextToVideoInput {
  promptText:       string;
  promptImage?:     string;
  durationSeconds?: 5 | 10;
  watermark?:       boolean;
  seed?:            number;
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE IMAGE-TO-VIDEO TASK
// ─────────────────────────────────────────────────────────────────────────────

export async function createImageToVideoTask(
  input: RunwayImageToVideoInput,
): Promise<RunwayTaskResult> {
  const client = getClient();

  const body = {
    model:         'gen3a_turbo',
    promptImage:   input.imageUrl,
    promptText:    input.motionPrompt,
    duration:      input.durationSeconds ?? 5,
    watermark:     input.watermark ?? false,
    ratio:         '9:16',   // Vertical for mobile/TikTok
    ...(input.seed != null ? { seed: input.seed } : {}),
  };

  try {
    const res = await client.post<{ id: string; status: string }>(
      '/image_to_video',
      body,
    );

    logger.info('RunwayML task created', { taskId: res.data.id });
    return { taskId: res.data.id, status: res.data.status as RunwayTaskStatus };
  } catch (err) {
    _handleRunwayError(err as AxiosError, 'create image-to-video task');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE TEXT-TO-VIDEO TASK
// ─────────────────────────────────────────────────────────────────────────────

export async function createTextToVideoTask(
  input: RunwayTextToVideoInput,
): Promise<RunwayTaskResult> {
  const client = getClient();

  const body = {
    model:       'gen3a_turbo',
    promptText:  input.promptText,
    duration:    input.durationSeconds ?? 5,
    watermark:   input.watermark ?? false,
    ratio:       '9:16',
    ...(input.promptImage ? { promptImage: input.promptImage } : {}),
    ...(input.seed != null ? { seed: input.seed } : {}),
  };

  try {
    const res = await client.post<{ id: string; status: string }>('/text_to_video', body);
    return { taskId: res.data.id, status: res.data.status as RunwayTaskStatus };
  } catch (err) {
    _handleRunwayError(err as AxiosError, 'create text-to-video task');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET TASK STATUS
// ─────────────────────────────────────────────────────────────────────────────

export async function getTaskStatus(taskId: string): Promise<RunwayTaskResult> {
  const client = getClient();

  try {
    const res = await client.get<{
      id:       string;
      status:   string;
      output?:  string[];
      failure?: string;
      progress?: number;
    }>(`/tasks/${taskId}`);

    const data = res.data;
    return {
      taskId:    data.id,
      status:    data.status as RunwayTaskStatus,
      outputUrl: data.output?.[0],
      error:     data.failure,
      progress:  data.progress,
    };
  } catch (err) {
    _handleRunwayError(err as AxiosError, `get task status ${taskId}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CANCEL TASK
// ─────────────────────────────────────────────────────────────────────────────

export async function cancelTask(taskId: string): Promise<void> {
  const client = getClient();
  try {
    await client.delete(`/tasks/${taskId}`);
    logger.info('RunwayML task cancelled', { taskId });
  } catch {
    // Non-fatal
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POLL UNTIL COMPLETE
// RunwayML tasks can take 2–5 minutes; poll every 10s with backoff
// ─────────────────────────────────────────────────────────────────────────────

export async function pollRunwayTaskUntilComplete(
  taskId:  string,
  opts?: {
    timeoutMs?:  number;
    signal?:     AbortSignal;
    onProgress?: (progress: number, status: RunwayTaskStatus) => void;
  },
): Promise<RunwayTaskResult> {
  const {
    timeoutMs  = 300_000,   // 5 min max for video
    signal,
    onProgress,
  } = opts ?? {};

  const deadline = Date.now() + timeoutMs;
  let   interval = 10_000;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await cancelTask(taskId);
      throw new AppError('GENERATION_TIMEOUT', 'Video generation was cancelled.', 499);
    }

    const result = await getTaskStatus(taskId);

    onProgress?.(result.progress ?? 0, result.status);

    if (result.status === 'SUCCEEDED') {
      if (!result.outputUrl) {
        throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'RunwayML task succeeded but no output URL returned.', 500);
      }
      logger.info('RunwayML task completed', { taskId, outputUrl: result.outputUrl });
      return result;
    }

    if (result.status === 'FAILED' || result.status === 'CANCELLED') {
      throw new AppError(
        'GENERATION_AI_PROVIDER_ERROR',
        result.error ?? 'RunwayML video generation failed.',
        500,
        { taskId, status: result.status },
      );
    }

    // THROTTLED = queue full, wait longer
    if (result.status === 'THROTTLED') {
      interval = Math.min(interval * 1.5, 30_000);
    } else {
      // RUNNING = processing; keep interval steady
      interval = Math.max(interval, 8_000);
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, interval);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('Aborted'));
      });
    });
  }

  await cancelTask(taskId);
  throw new AppError(
    'GENERATION_TIMEOUT',
    'Video generation timed out. Please try again.',
    504,
    { taskId },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ERROR HANDLER
// ─────────────────────────────────────────────────────────────────────────────

function _handleRunwayError(err: AxiosError, context: string): never {
  const status  = err.response?.status ?? 0;
  const message = (err.response?.data as Record<string,string> | undefined)?.message
    ?? err.message
    ?? 'Unknown RunwayML error';

  logger.error(`RunwayML error: ${context}`, { status, message });

  if (status === 401)  throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'RunwayML authentication failed.', 503);
  if (status === 402)  throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'RunwayML account credits exhausted.', 503);
  if (status === 429)  throw new AppError('RATE_LIMIT_EXCEEDED', 'RunwayML rate limit reached. Please try again later.', 503);
  if (status === 422)  throw new AppError('VALIDATION_ERROR', `Invalid video parameters: ${message}`, 422);

  throw new AppError('GENERATION_AI_PROVIDER_ERROR', 'Video generation service temporarily unavailable.', 503, { runwayStatus: status });
}
