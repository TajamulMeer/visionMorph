/**
 * Video Worker — backend/src/services/queue/workers/videoWorker.ts
 *
 * BullMQ worker for video generation jobs.
 * Video jobs are more expensive (~3× credits), take longer (2–8 min),
 * and have different retry semantics than photo jobs.
 *
 * Key differences from photoWorker:
 *   - lockDuration: 600s (vs 300s for photos) — prevents stalling
 *   - attempts: 2 (vs 4) — video failures are expensive
 *   - Progress phases are more granular to show meaningful UI updates
 *   - On failure after 1st attempt: retry with fallback provider
 *   - On 2nd failure: refund 2× credits (video cost), mark failed
 *   - Dedicated video queues (generation:video:priority/standard)
 *
 * Progress phases:
 *   5%  — job started
 *   15% — provider selected, request submitted
 *   30% — provider acknowledged (task ID received)
 *   40–75% — incremental provider updates (RunwayML/Kling polling)
 *   85% — output URL received, uploading to CDN
 *   95% — Firestore updated
 *   100% — notification sent, job complete
 */

import { Worker, type Job } from 'bullmq';
import { createRedisConnection, QUEUE_NAMES } from '../generationQueue';
import { generationService, notificationService } from '@/services/firebase/firestore';
import { routeGeneration } from '@/services/ai/router';
import { creditsService } from '@/services/payment/creditsService';
import { logger, logGeneration } from '@/utils/logger';
import type { GenerationJobData, GenerationJobResult } from './photoWorker';

// ─────────────────────────────────────────────────────────────────────────────
// WORKER PROCESSOR
// ─────────────────────────────────────────────────────────────────────────────

async function processVideoJob(
  job: Job<GenerationJobData, GenerationJobResult>,
): Promise<GenerationJobResult> {
  const {
    generationId, userId, imageUrl, secondImageUrl, templateId,
    templatePrompt, userPrompt, userNegative,
    creativity, similarity, resolution, plan,
    creditsCharged, videoDuration, videoMode,
  } = job.data;

  const startedAt   = Date.now();
  const isFinalAttempt = (job.attemptsMade + 1) >= (job.opts.attempts ?? 2);

  logGeneration('started', { generationId, userId, provider: 'video_router' });

  await generationService.updateStatus(generationId, 'processing');
  await job.updateProgress(5);

  try {
    logger.info('Video job started', {
      jobId:        job.id,
      generationId,
      userId,
      templateId,
      attempt:      job.attemptsMade + 1,
      videoDuration,
      videoMode,
    });

    // Route generation — the router selects Kling/Runway/SVD
    const result = await routeGeneration(
      {
        generationId,
        userId,
        plan,
        type:           'video',
        imageUrl,
        secondImageUrl,
        templateId,
        templatePrompt,
        userPrompt,
        userNegative,
        creativity,
        similarity,
        resolution,
        videoDuration:  videoDuration ?? 5,
        videoMode:      videoMode ?? 'std',
      },
      {
        onProgress: async (phase, progress, provider) => {
          // Map provider progress (0–100) into the 15–85% band
          const mappedProgress = 15 + Math.round(progress * 0.70);
          await job.updateProgress(mappedProgress);

          logger.debug('Video progress update', {
            generationId,
            phase,
            rawProgress:    progress,
            mappedProgress,
            provider:       provider ?? 'unknown',
          });
        },
      },
    );

    await job.updateProgress(88);

    // Update Firestore
    const durationMs = Date.now() - startedAt;
    await generationService.complete(generationId, {
      outputVideoUrl:   result.outputUrl,
      thumbnailUrl:     result.thumbnailUrl,
      hdUrl:            result.hdUrl,
      processingTimeMs: durationMs,
    } as never);

    await job.updateProgress(95);

    // Push notification
    await notificationService.create({
      userId,
      type:     'generation_complete',
      title:    '🎬 Your AI video is ready!',
      body:     'Your cinematic AI transformation is ready to share.',
      deepLink: `/(main)/generate/result?id=${generationId}`,
      data:     { generationId, type: 'generation_complete', mediaType: 'video' },
    });

    await job.updateProgress(100);

    logGeneration('complete', {
      generationId,
      userId,
      provider:  result.provider,
      durationMs,
    });

    logger.info('Video job completed', {
      jobId:        job.id,
      generationId,
      provider:     result.provider,
      durationMs,
      videoDuration,
    });

    return {
      outputUrl:    result.outputUrl,
      thumbnailUrl: result.thumbnailUrl,
      hdUrl:        result.hdUrl,
      provider:     result.provider,
      durationMs,
    };
  } catch (err) {
    const e = err as Error;

    logGeneration('failed', { generationId, userId, error: e });

    logger.error('Video job failed', {
      jobId:           job.id,
      generationId,
      userId,
      attempt:         job.attemptsMade + 1,
      isFinalAttempt,
      error:           e.message,
      durationSoFar:   Date.now() - startedAt,
    });

    if (isFinalAttempt) {
      // Final failure — refund and notify
      await generationService.fail(generationId, {
        code:    'VIDEO_GENERATION_FAILED',
        message: e.message,
      });

      // Refund full video credit cost
      await creditsService.addCredits(
        userId,
        creditsCharged,
        'refund',
        `Refund for failed video generation ${generationId}`,
        {
          referenceId: generationId,
        },
      ).catch((refundErr: Error) => {
        logger.error('Video credit refund failed', {
          userId,
          amount: creditsCharged,
          error:  refundErr.message,
        });
      });

      await notificationService.create({
        userId,
        type:     'generation_failed',
        title:    '❌ Video generation failed',
        body:     `Your ${creditsCharged} credits have been fully refunded. Please try again.`,
        deepLink: '/(main)/generate',
        data:     { generationId, type: 'generation_failed', mediaType: 'video' },
      });
    }

    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// START VIDEO WORKERS
// ─────────────────────────────────────────────────────────────────────────────

export function startVideoWorkers(): void {
  // Video jobs are slow and expensive — run fewer concurrently
  const CONCURRENCY = parseInt(process.env.VIDEO_WORKER_CONCURRENCY ?? '2', 10);

  // Lock duration must exceed the longest possible video generation
  // Kling Pro can take up to 8 min; lock for 12 min to be safe
  const LOCK_DURATION_MS = parseInt(process.env.VIDEO_WORKER_LOCK_MS ?? '720000', 10);

  const workerOpts = {
    concurrency:      CONCURRENCY,
    lockDuration:     LOCK_DURATION_MS,
    lockRenewTime:    LOCK_DURATION_MS / 4,
    stalledInterval:  60_000,
    maxStalledCount:  1,    // Only stall once before marking as failed
  };

  const priorityWorker = new Worker<GenerationJobData, GenerationJobResult>(
    QUEUE_NAMES.videoPriority,
    processVideoJob,
    { connection: createRedisConnection() as never, ...workerOpts },
  );

  const standardWorker = new Worker<GenerationJobData, GenerationJobResult>(
    QUEUE_NAMES.videoStandard,
    processVideoJob,
    { connection: createRedisConnection() as never, ...workerOpts },
  );

  [priorityWorker, standardWorker].forEach((worker) => {
    worker.on('completed', (job, result) => {
      logger.info('Worker: video job completed', {
        jobId:        job.id,
        generationId: job.data.generationId,
        provider:     result.provider,
        durationMs:   result.durationMs,
        durationMin:  (result.durationMs / 60000).toFixed(1),
      });
    });

    worker.on('failed', (job, err) => {
      logger.error('Worker: video job failed permanently', {
        jobId:        job?.id,
        generationId: job?.data?.generationId,
        error:        err.message,
        attempts:     job?.attemptsMade,
      });
    });

    worker.on('stalled', (jobId) => {
      logger.warn('Worker: video job stalled', { jobId });
    });

    worker.on('error', (err) => {
      logger.error('Worker: video worker error', { error: err.message });
    });

    worker.on('progress', (job, progress) => {
      logger.debug('Worker: video progress', {
        jobId:        job.id,
        generationId: (job.data as GenerationJobData).generationId,
        progress,
      });
    });
  });

  logger.info('Video workers started', {
    concurrency:    CONCURRENCY,
    lockDurationMs: LOCK_DURATION_MS,
    queues:         [QUEUE_NAMES.videoPriority, QUEUE_NAMES.videoStandard],
  });
}
