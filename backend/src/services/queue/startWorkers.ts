/**
 * Worker Process Entry Point — backend/src/services/queue/startWorkers.ts
 *
 * Run as a SEPARATE process from the API server:
 *   npm run worker
 *   # or: tsx watch src/services/queue/startWorkers.ts
 *
 * In production, this is a separate Railway/Render service that:
 *   - Does NOT serve HTTP traffic
 *   - Connects to the same Redis as the API
 *   - Processes BullMQ jobs in the background
 *   - Handles graceful shutdown on SIGTERM
 *
 * Using separate processes allows:
 *   - Horizontal scaling of workers independently of the API
 *   - Worker crashes don't affect the API server
 *   - Different resource limits (workers need more CPU/memory)
 *   - GPU instances for AI inference (future)
 */

import 'dotenv/config';
import { startPhotoWorkers } from './workers/photoWorker';
import { startVideoWorkers } from './workers/videoWorker';
import { closeQueues } from './generationQueue';
import { logger } from '@/utils/logger';

// Ensure Firebase Admin is initialised
import '@/services/firebase/admin';

async function main(): Promise<void> {
  logger.info('Starting VisionMorph AI worker process', {
    nodeVersion: process.version,
    pid:         process.pid,
    env:         process.env.NODE_ENV,
  });

  // Start photo workers
  startPhotoWorkers();

  // Start video workers
  startVideoWorkers();

  logger.info('All workers started and listening for jobs');

  // Keep process alive
  process.on('SIGTERM', async () => {
    logger.info('SIGTERM received — graceful shutdown');
    try {
      await closeQueues();
      logger.info('Worker process shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error('Worker shutdown error', { err });
      process.exit(1);
    }
  });

  process.on('SIGINT', async () => {
    logger.info('SIGINT received — graceful shutdown');
    try {
      await closeQueues();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  });

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception in worker', { error: err.message, stack: err.stack });
    // Don't exit — BullMQ will recover the job
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection in worker', { reason: String(reason) });
  });
}

main().catch((err) => {
  logger.error('Fatal worker startup error', { err });
  process.exit(1);
});
