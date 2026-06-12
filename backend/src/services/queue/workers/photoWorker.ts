/**
 * Photo Worker — backend/src/services/queue/workers/photoWorker.ts
 *
 * BullMQ worker that processes photo generation jobs.
 * Registered on both generation:photo:priority and generation:photo:standard.
 *
 * Job lifecycle:
 *   1. Mark generation as 'processing' in Firestore
 *   2. Emit progress: 10% (processing)
 *   3. Call routeGeneration() → AI router picks best provider
 *   4. Emit progress: 80% (AI complete, uploading)
 *   5. Store result to CDN (downloadAndStore)
 *   6. Update Firestore generation record to 'complete'
 *   7. Increment user stats
 *   8. Send push notification
 *   9. Emit progress: 100%
 *
 * On any failure:
 *   - Refund credits
 *   - Mark generation 'failed' with error details
 *   - Send failure notification
 *   - Re-throw so BullMQ can retry (up to 4 attempts)
 *
 * Concurrency: configurable via PHOTO_WORKER_CONCURRENCY env var (default: 3)
 */

import { Worker, type Job } from 'bullmq';
import { createRedisConnection, QUEUE_NAMES } from '../generationQueue';
import { generationService, notificationService } from '@/services/firebase/firestore';
import { routeGeneration, type AIProvider } from '@/services/ai/router';
import { creditsService } from '@/services/payment/creditsService';
import { logger, logGeneration } from '@/utils/logger';

// ─────────────────────────────────────────────────────────────────────────────
// JOB TYPES (exported — consumed by generationQueue.ts and routes)
// ─────────────────────────────────────────────────────────────────────────────

export interface GenerationJobData {
  generationId:     string;
  userId:           string;
  plan:             string;
  type:             'photo' | 'video';
  imageUrl:         string;
  secondImageUrl?:  string;
  templateId:       string;
  templatePrompt:   string;
  userPrompt?:      string;
  userNegative?:    string;
  creativity:       number;
  similarity:       number;
  resolution:       'standard' | 'hd' | '4k';
  isPublic:         boolean;
  creditsCharged:   number;
  // Video-specific
  videoDuration?:   5 | 10;
  videoMode?:       'std' | 'pro';
}

export interface GenerationJobResult {
  outputUrl:    string;
  thumbnailUrl: string;
  hdUrl:        string;
  provider:     AIProvider;
  durationMs:   number;
}

// ─────────────────────────────────────────────────────────────────────────────
// WORKER PROCESSOR
// ─────────────────────────────────────────────────────────────────────────────

async function processPhotoJob(
  job: Job<GenerationJobData, GenerationJobResult>,
): Promise<GenerationJobResult> {
  const {
    generationId, userId, imageUrl, secondImageUrl, templateId,
    templatePrompt, userPrompt, userNegative,
    creativity, similarity, resolution, plan, creditsCharged,
  } = job.data;

  const startedAt = Date.now();

  logGeneration('started', {
    generationId,
    userId,
    provider: 'router',
  });

  try {
    // 1. Transition to processing
    await generationService.updateStatus(generationId, 'processing');
    await job.updateProgress(10);

    // 2. Route to AI provider and generate
    const result = await routeGeneration(
      {
        generationId,
        userId,
        plan,
        type:           'photo',
        imageUrl,
        secondImageUrl,
        templateId,
        templatePrompt,
        userPrompt,
        userNegative,
        creativity,
        similarity,
        resolution,
      },
      {
        onProgress: async (phase, progress) => {
          await job.updateProgress(10 + Math.round(progress * 0.7));  // Maps 0–100 → 10–80
          logger.debug('Photo generation progress', { generationId, phase, progress });
        },
      },
    );

    await job.updateProgress(85);

    // 3. Complete generation record in Firestore
    const durationMs = Date.now() - startedAt;
    await generationService.complete(generationId, {
      outputImageUrl:   result.outputUrl,
      thumbnailUrl:     result.thumbnailUrl,
      hdUrl:            result.hdUrl,
      processingTimeMs: durationMs,
    });

    await job.updateProgress(95);

    // 4. Push notification
    await notificationService.create({
      userId,
      type:     'generation_complete',
      title:    '✨ Your AI creation is ready!',
      body:     'Tap to view, share, and download your transformation.',
      deepLink: `/(main)/generate/result?id=${generationId}`,
      data:     { generationId, type: 'generation_complete' },
    });

    await job.updateProgress(100);

    logGeneration('complete', {
      generationId,
      userId,
      provider:  result.provider,
      durationMs,
    });

    logger.info('Photo job completed', {
      jobId:        job.id,
      generationId,
      provider:     result.provider,
      durationMs,
      attempts:     job.attemptsMade + 1,
    });

    return {
      outputUrl:    result.outputUrl,
      thumbnailUrl: result.thumbnailUrl,
      hdUrl:        result.hdUrl,
      provider:     result.provider,
      durationMs,
    };
  } catch (err) {
    const e        = err as Error;
    const isFinal  = (job.attemptsMade + 1) >= (job.opts.attempts ?? 4);

    logGeneration('failed', { generationId, userId, error: e });

    logger.error('Photo job failed', {
      jobId:        job.id,
      generationId,
      userId,
      attempt:      job.attemptsMade + 1,
      maxAttempts:  job.opts.attempts ?? 4,
      isFinal,
      error:        e.message,
    });

    if (isFinal) {
      // Mark failed + refund credits on last attempt
      await generationService.fail(generationId, {
        code:    'GENERATION_FAILED',
        message: e.message,
      });

      await creditsService.addCredits(
        userId,
        creditsCharged,
        'refund',
        `Credit refund for failed generation ${generationId}`,
        {
          referenceId: generationId,
        },
      ).catch((refundErr: Error) => {
        logger.error('Credit refund failed', { userId, amount: creditsCharged, error: refundErr.message });
      });

      await notificationService.create({
        userId,
        type:     'generation_failed',
        title:    '❌ Your creation failed',
        body:     'Your credits have been refunded. Please try again.',
        deepLink: '/(main)/generate',
        data:     { generationId, type: 'generation_failed' },
      });
    }

    // Re-throw so BullMQ can retry
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// START PHOTO WORKERS
// ─────────────────────────────────────────────────────────────────────────────

export function startPhotoWorkers(): void {
  const CONCURRENCY = parseInt(process.env.PHOTO_WORKER_CONCURRENCY ?? '3', 10);
  const LOCK_DURATION = parseInt(process.env.WORKER_LOCK_DURATION_MS ?? '300000', 10);

  const workerOpts = {
    concurrency:  CONCURRENCY,
    lockDuration: LOCK_DURATION,
    lockRenewTime: LOCK_DURATION / 4,
    stalledInterval: 30_000,
    maxStalledCount: 2,
  };

  const priorityWorker = new Worker<GenerationJobData, GenerationJobResult>(
    QUEUE_NAMES.photoPriority,
    processPhotoJob,
    { connection: createRedisConnection() as never, ...workerOpts },
  );

  const standardWorker = new Worker<GenerationJobData, GenerationJobResult>(
    QUEUE_NAMES.photoStandard,
    processPhotoJob,
    { connection: createRedisConnection() as never, ...workerOpts },
  );

  [priorityWorker, standardWorker].forEach((worker) => {
    worker.on('completed', (job, result) => {
      logger.info('Worker: photo job completed', {
        jobId:        job.id,
        generationId: job.data.generationId,
        provider:     result.provider,
        durationMs:   result.durationMs,
      });
    });

    worker.on('failed', (job, err) => {
      logger.error('Worker: photo job failed permanently', {
        jobId:        job?.id,
        generationId: job?.data?.generationId,
        error:        err.message,
        attempts:     job?.attemptsMade,
      });
    });

    worker.on('stalled', (jobId) => {
      logger.warn('Worker: photo job stalled', { jobId });
    });

    worker.on('error', (err) => {
      logger.error('Worker: unexpected error', { error: err.message });
    });
  });

  logger.info(`Photo workers started`, {
    concurrency:     CONCURRENCY,
    lockDurationMs:  LOCK_DURATION,
    queues:          [QUEUE_NAMES.photoPriority, QUEUE_NAMES.photoStandard],
  });
}
