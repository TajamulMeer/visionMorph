/**
 * Generation Queue — backend/src/services/queue/generationQueue.ts
 *
 * BullMQ queue management. This file owns:
 *   - Redis connection factory (with retry and TLS support)
 *   - Priority queue (Pro/paid users) + Standard queue (free users)
 *   - enqueueGeneration() — single entry point for all callers
 *   - getQueuePosition() — for real-time queue depth UI
 *   - getQueueMetrics()  — for admin dashboard
 *   - startGenerationWorkers() — registers photo + video workers
 *
 * Worker logic lives in ./workers/photoWorker and ./workers/videoWorker.
 *
 * Queue strategy:
 *   Yearly → priority 1 (highest)
 *   Monthly / Weekly → priority 3
 *   Free → priority 10 (lowest)
 *
 *   Video jobs always go to a dedicated video queue to prevent them
 *   from blocking the faster photo queue.
 */

import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { generationService } from '@/services/firebase/firestore';
import { logger } from '@/utils/logger';
import type { GenerationJobData, GenerationJobResult } from './workers/photoWorker';

export type { GenerationJobData, GenerationJobResult };

// ─────────────────────────────────────────────────────────────────────────────
// REDIS CONNECTION
// ─────────────────────────────────────────────────────────────────────────────

const REDIS_CONFIG = {
  maxRetriesPerRequest: null as null,   // Required by BullMQ (don't change type)
  enableReadyCheck:     false,
  connectTimeout:       10_000,
  retryStrategy:        (times: number): number => Math.min(times * 1000, 10_000),
};

export function createRedisConnection(): Redis {
  const url      = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const password = process.env.REDIS_PASSWORD || undefined;
  const tls      = process.env.REDIS_TLS === 'true';

  const client = new Redis(url, {
    ...REDIS_CONFIG,
    ...(password ? { password } : {}),
    ...(tls ? { tls: {} } : {}),
  });

  client.on('connect',  () => logger.debug('[Redis] Connected'));
  client.on('error',    (err: Error) => logger.error('[Redis] Error', { error: err.message }));
  client.on('close',    () => logger.warn('[Redis] Connection closed'));
  client.on('reconnecting', () => logger.info('[Redis] Reconnecting...'));

  return client;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUEUE NAMES
// ─────────────────────────────────────────────────────────────────────────────

export const QUEUE_NAMES = {
  photoPriority: 'generation-photo-priority',
  photoStandard: 'generation-photo-standard',
  videoPriority: 'generation-video-priority',
  videoStandard: 'generation-video-standard',
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// QUEUE DEFAULTS
// ─────────────────────────────────────────────────────────────────────────────

const PHOTO_QUEUE_DEFAULTS = {
  attempts:         4,
  backoff:          { type: 'exponential' as const, delay: 5_000 },
  removeOnComplete: { count: 500, age: 48 * 3600 },
  removeOnFail:     { count: 200, age: 7 * 24 * 3600 },
};

const VIDEO_QUEUE_DEFAULTS = {
  attempts:         2,    // Video retries are expensive
  backoff:          { type: 'exponential' as const, delay: 30_000 },
  removeOnComplete: { count: 200, age: 48 * 3600 },
  removeOnFail:     { count: 100, age: 7 * 24 * 3600 },
};

// ─────────────────────────────────────────────────────────────────────────────
// QUEUE SINGLETONS
// ─────────────────────────────────────────────────────────────────────────────

let _queues: Record<string, Queue<GenerationJobData, GenerationJobResult>> | null = null;

function getQueues(): Record<string, Queue<GenerationJobData, GenerationJobResult>> {
  if (_queues) return _queues;

  _queues = {
    [QUEUE_NAMES.photoPriority]: new Queue<GenerationJobData, GenerationJobResult>(
      QUEUE_NAMES.photoPriority,
      { connection: createRedisConnection() as never, defaultJobOptions: PHOTO_QUEUE_DEFAULTS },
    ),
    [QUEUE_NAMES.photoStandard]: new Queue<GenerationJobData, GenerationJobResult>(
      QUEUE_NAMES.photoStandard,
      { connection: createRedisConnection() as never, defaultJobOptions: PHOTO_QUEUE_DEFAULTS },
    ),
    [QUEUE_NAMES.videoPriority]: new Queue<GenerationJobData, GenerationJobResult>(
      QUEUE_NAMES.videoPriority,
      { connection: createRedisConnection() as never, defaultJobOptions: VIDEO_QUEUE_DEFAULTS },
    ),
    [QUEUE_NAMES.videoStandard]: new Queue<GenerationJobData, GenerationJobResult>(
      QUEUE_NAMES.videoStandard,
      { connection: createRedisConnection() as never, defaultJobOptions: VIDEO_QUEUE_DEFAULTS },
    ),
  };

  return _queues;
}

// Convenience accessors
export const getPhotoPriorityQueue = () => getQueues()[QUEUE_NAMES.photoPriority]!;
export const getPhotoStandardQueue = () => getQueues()[QUEUE_NAMES.photoStandard]!;
export const getVideoPriorityQueue = () => getQueues()[QUEUE_NAMES.videoPriority]!;
export const getVideoStandardQueue = () => getQueues()[QUEUE_NAMES.videoStandard]!;

// ─────────────────────────────────────────────────────────────────────────────
// PRIORITY LEVELS
// ─────────────────────────────────────────────────────────────────────────────

const PLAN_PRIORITY: Record<string, number> = {
  yearly:  1,
  monthly: 3,
  weekly:  5,
  free:    10,
};

const PREMIUM_PLANS = new Set(['weekly', 'monthly', 'yearly']);

// ─────────────────────────────────────────────────────────────────────────────
// ENQUEUE GENERATION
// ─────────────────────────────────────────────────────────────────────────────

export async function enqueueGeneration(
  data:  GenerationJobData,
  opts?: { delay?: number; deduplicate?: boolean },
): Promise<string> {
  const queues    = getQueues();
  const isPremium = PREMIUM_PLANS.has(data.plan);
  const isVideo   = data.type === 'video';

  const queueName = isVideo
    ? (isPremium ? QUEUE_NAMES.videoPriority : QUEUE_NAMES.videoStandard)
    : (isPremium ? QUEUE_NAMES.photoPriority : QUEUE_NAMES.photoStandard);

  const queue    = queues[queueName]!;
  const priority = PLAN_PRIORITY[data.plan] ?? 10;

  // Timeout: videos can take much longer
  const jobTimeout = isVideo ? 600_000 : 180_000;

  const jobOptions = {
    priority,
    delay:   opts?.delay,
    timeout: jobTimeout,
    // Idempotency: same generationId = same job (prevents duplicate processing)
    jobId:   opts?.deduplicate !== false ? data.generationId : undefined,
  };

  const job = await queue.add('process', data, jobOptions);

  // Snapshot queue position for UI
  const waitingCount = await queue.getWaitingCount();

  await generationService.updateStatus(data.generationId, 'queued', {
    providerQueue:  queueName,
    queuePosition:  waitingCount,
    estimatedWaitSecs: waitingCount * (isVideo ? 120 : 30),
  } as never);

  logger.info('Generation enqueued', {
    generationId: data.generationId,
    jobId:        job.id,
    queueName,
    priority,
    queueDepth:   waitingCount,
    type:         data.type,
  });

  return job.id ?? data.generationId;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUEUE POSITION LOOKUP
// ─────────────────────────────────────────────────────────────────────────────

export async function getQueuePosition(generationId: string): Promise<number | null> {
  const queues    = Object.values(getQueues());

  for (const queue of queues) {
    try {
      const job = await queue.getJob(generationId);
      if (!job) continue;

      const state = await job.getState();
      if (state === 'waiting' || state === 'delayed') {
        const waiting = await queue.getWaiting();
        const pos     = waiting.findIndex((j) => j.id === generationId);
        if (pos !== -1) return pos + 1;
      }
    } catch {
      // Queue lookup failed — continue
    }
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUEUE METRICS (for admin dashboard)
// ─────────────────────────────────────────────────────────────────────────────

export async function getQueueMetrics(): Promise<Record<string, {
  waiting:    number;
  active:     number;
  completed:  number;
  failed:     number;
  delayed:    number;
}>> {
  const queues  = getQueues();
  const metrics: Record<string, {
    waiting:    number;
    active:     number;
    completed:  number;
    failed:     number;
    delayed:    number;
  }> = {};

  await Promise.all(
    Object.entries(queues).map(async ([name, queue]) => {
      const counts = await queue.getJobCounts(
        'waiting', 'active', 'completed', 'failed', 'delayed',
      );
      metrics[name] = {
        waiting:   counts.waiting   ?? 0,
        active:    counts.active    ?? 0,
        completed: counts.completed ?? 0,
        failed:    counts.failed    ?? 0,
        delayed:   counts.delayed   ?? 0,
      };
    }),
  );

  return metrics;
}

// ─────────────────────────────────────────────────────────────────────────────
// START WORKERS
// ─────────────────────────────────────────────────────────────────────────────

export async function startGenerationWorkers(): Promise<void> {
  const { startPhotoWorkers } = await import('./workers/photoWorker');
  const { startVideoWorkers } = await import('./workers/videoWorker');

  startPhotoWorkers();
  startVideoWorkers();

  logger.info('All generation workers started');
}

// ─────────────────────────────────────────────────────────────────────────────
// GRACEFUL SHUTDOWN
// ─────────────────────────────────────────────────────────────────────────────

export async function closeQueues(): Promise<void> {
  const queues = _queues;
  if (!queues) return;

  await Promise.all(Object.values(queues).map((q) => q.close()));
  logger.info('All queues closed');
}
