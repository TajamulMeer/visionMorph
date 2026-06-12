/**
 * Generation Routes — backend/src/api/routes/generation.ts
 *
 * POST   /generation                — create + enqueue AI generation job
 * GET    /generation/:id/status     — poll job progress
 * GET    /generation/history        — user's past generations (paginated)
 * GET    /generation/:id            — single generation detail
 * DELETE /generation/:id            — delete user's own generation
 * POST   /generation/:id/like       — toggle like
 * POST   /generation/:id/report     — report inappropriate content
 * GET    /generation/public         — public gallery feed
 * POST   /generation/upload-url     — request a signed upload URL
 *
 * POST /webhooks/replicate          — Replicate async completion webhook
 */

import type { Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, optionalAuth, getLocals } from '@/api/middleware/auth';
import { requireCredits } from '@/api/middleware/subscription';
import { asyncHandler, sendSuccess, sendError, AppError } from '@/utils/errorHandler';
import { generationService } from '@/services/firebase/firestore';
import { createUploadUrl } from '@/services/storage/cdn';
import { downloadAndStore, StoragePaths } from '@/services/storage/cdn';
import { enqueueGeneration, getQueuePosition } from '@/services/queue/generationQueue';
import { db } from '@/services/firebase/admin';
import { logger } from '@/utils/logger';
import type { GenerationStatus, TemplateCategory } from '@visionmorph/shared';

const router = Router();

// ─────────────────────────────────────────────────────────────────────────────
// SCHEMAS
// ─────────────────────────────────────────────────────────────────────────────

const CreateGenerationSchema = z.object({
  templateId:      z.string().min(1).max(100),
  inputImageUrl:   z.string().url(),
  prompt:          z.string().max(500).optional(),
  negativePrompt:  z.string().max(300).optional(),
  creativity:      z.number().int().min(1).max(10).default(7),
  similarity:      z.number().int().min(1).max(10).default(8),
  resolution:      z.enum(['standard', 'hd', '4k']).default('standard'),
  isPublic:        z.boolean().default(true),
  type:            z.enum(['photo', 'video']).default('photo'),
});

const UploadUrlSchema = z.object({
  filename:      z.string().min(1).max(200),
  mimeType:      z.enum(['image/jpeg', 'image/png', 'image/heic', 'image/webp', 'image/gif']),
  fileSizeBytes: z.number().int().min(1).max(10 * 1024 * 1024),
});

// ─────────────────────────────────────────────────────────────────────────────
// Template catalog lookup (resolves templateId → prompt)
// In production this reads from Firestore templates collection
// ─────────────────────────────────────────────────────────────────────────────

async function resolveTemplate(templateId: string): Promise<{
  prompt:    string;
  negative?: string;
  category:  string;
  isPremium: boolean;
  creditCost: number;
}> {
  const snap = await db.collection('templates').doc(templateId).get();
  if (snap.exists) {
    const data = snap.data() as {
      prompt:     string;
      negative?:  string;
      category:   string;
      isPremium:  boolean;
      creditCost: number;
    };
    return data;
  }

  // Fallback prompt for development
  const fallbackCategory = templateId.includes('fantasy') ? 'fantasy' : 'professional';
  return {
    prompt:     `Transform subject into ${templateId.replace(/_/g, ' ')} style, highly detailed, cinematic lighting`,
    category:   fallbackCategory,
    isPremium:  false,
    creditCost: 10,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /generation/upload-url — must be before /:id routes to avoid conflict
// ─────────────────────────────────────────────────────────────────────────────

router.post('/upload-url',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = getLocals(res);
    const body     = UploadUrlSchema.parse(req.body);
    const result   = await createUploadUrl({ uid, ...body });
    sendSuccess(res, result);
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /generation/history
// ─────────────────────────────────────────────────────────────────────────────

router.get('/history',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = getLocals(res);
    const limit    = Math.min(parseInt(String(req.query['limit']  ?? '20'), 10), 50);
    const cursor   = req.query['cursor']  as string | undefined;
    const type     = req.query['type']    as string | undefined;
    const status   = req.query['status']  as GenerationStatus | undefined;

    const result = await generationService.getUserHistory({
      userId: uid, limit, cursor, type, status,
    });

    sendSuccess(res, result, 200, {
      pagination: {
        cursor:     cursor,
        nextCursor: result.nextCursor,
        hasMore:    result.hasMore,
        limit,
      },
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /generation/public — public gallery feed
// ─────────────────────────────────────────────────────────────────────────────

router.get('/public',
  optionalAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const limit    = Math.min(parseInt(String(req.query['limit']    ?? '20'), 10), 50);
    const cursor   = req.query['cursor']   as string | undefined;
    const category = req.query['category'] as string | undefined;
    const type     = req.query['type']     as string | undefined;
    const sortBy   = (req.query['sortBy']  as 'likes' | 'createdAt') ?? 'createdAt';

    const result = await generationService.getPublicGallery({
      limit, cursor, category, type, sortBy,
    });

    sendSuccess(res, result, 200, {
      pagination: { cursor, nextCursor: result.nextCursor, hasMore: result.hasMore, limit },
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /generation — create and enqueue
// ─────────────────────────────────────────────────────────────────────────────

router.post('/',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const locals = getLocals(res);
    const { uid, plan } = locals;

    const body     = CreateGenerationSchema.parse(req.body);
    const template = await resolveTemplate(body.templateId);

    // Premium template check
    if (template.isPremium && !['weekly', 'monthly', 'yearly'].includes(plan)) {
      throw AppError.subscriptionRequired('premium styles');
    }

    // Resolution check (4K requires yearly)
    if (body.resolution === '4k' && plan !== 'yearly') {
      throw AppError.subscriptionRequired('4K resolution');
    }

    const creditCost = body.type === 'video'
      ? template.creditCost * 3   // Videos cost 3× credits
      : template.creditCost;

    // Credit validation + deduction (atomic Firestore transaction)
    const creditMiddleware = requireCredits(creditCost);
    await new Promise<void>((resolve, reject) => {
      creditMiddleware(req, res, (err?: unknown) => {
        if (err) reject(err as Error);
        else resolve();
      });
    });

    const creditsCharged = (res.locals as Record<string, unknown>).creditsCharged as number ?? creditCost;

    // Create generation document
    const nowISO = new Date().toISOString();
    const generation = await generationService.create({
      userId:       uid,
      type:         body.type,
      status:       'queued',
      inputImageUrl: body.inputImageUrl,
      style: {
        id:        body.templateId,
        name:      body.templateId.replace(/_/g, ' '),
        category:  template.category as TemplateCategory,
        isPremium: template.isPremium,
      },
      prompt: {
        positive:     body.prompt ?? '',
        negative:     body.negativePrompt ?? '',
        finalPrompt:  `${template.prompt}${body.prompt ? `, ${body.prompt}` : ''}`,
      },
      settings: {
        creativity: body.creativity,
        similarity: body.similarity,
        resolution: body.resolution,
        numOutputs: 1,
      },
      aiProvider:    'replicate',
      creditsUsed:   creditsCharged,
      isPublic:      body.isPublic,
      likes:         0,
      shares:        0,
      comments:      0,
      tags:          [template.category],
      createdAt:     nowISO,
      updatedAt:     nowISO,
    });

    // Enqueue for async processing
    await enqueueGeneration({
      generationId:   generation.id,
      userId:         uid,
      plan,
      type:           body.type,
      imageUrl:       body.inputImageUrl,
      templateId:     body.templateId,
      templatePrompt: template.prompt,
      userPrompt:     body.prompt,
      userNegative:   body.negativePrompt,
      creativity:     body.creativity,
      similarity:     body.similarity,
      resolution:     body.resolution,
      isPublic:       body.isPublic,
      creditsCharged,
    });

    logger.info('Generation created', { generationId: generation.id, uid, templateId: body.templateId });

    sendSuccess(res, {
      generationId:   generation.id,
      status:         'queued',
      creditsCharged,
    }, 202);
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /generation/:id/status
// ─────────────────────────────────────────────────────────────────────────────

router.get('/:id/status',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }  = getLocals(res);
    const { id }   = req.params as { id: string };

    const generation = await generationService.requireById(id);

    // Users can only see their own generation status
    if (generation.userId !== uid && !(getLocals(res).isAdmin)) {
      throw AppError.forbidden();
    }

    const queuePosition = generation.status === 'queued'
      ? await getQueuePosition(id)
      : undefined;

    const response = {
      id:             generation.id,
      status:         generation.status,
      progress:       statusToProgress(generation.status),
      queuePosition:  queuePosition ?? undefined,
      estimatedSecs:  queuePosition != null ? queuePosition * 20 : undefined,
      result:         generation.status === 'complete' ? {
        outputUrls:  generation.outputImageUrl ? [generation.outputImageUrl] : [],
        thumbnailUrl: generation.thumbnailUrl,
        hdUrl:        generation.hdUrl,
      } : undefined,
      error: generation.status === 'failed' ? {
        code: 'GENERATION_FAILED',
        message: 'Generation failed',
      } : undefined,
    };

    sendSuccess(res, response);
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /generation/:id
// ─────────────────────────────────────────────────────────────────────────────

router.get('/:id',
  optionalAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid }      = getLocals(res);
    const { id }       = req.params as { id: string };
    const generation   = await generationService.requireById(id);

    // Private generations only visible to owner
    if (!generation.isPublic && generation.userId !== uid) {
      throw AppError.forbidden();
    }

    sendSuccess(res, { generation });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /generation/:id
// ─────────────────────────────────────────────────────────────────────────────

router.delete('/:id',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const { id }  = req.params as { id: string };
    await generationService.delete(id, uid);
    sendSuccess(res, { deleted: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /generation/:id/like
// ─────────────────────────────────────────────────────────────────────────────

router.post('/:id/like',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const { id }  = req.params as { id: string };
    const result  = await generationService.toggleLike(id, uid);
    sendSuccess(res, result);
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /generation/:id/report
// ─────────────────────────────────────────────────────────────────────────────

router.post('/:id/report',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const { uid } = getLocals(res);
    const { id }  = req.params as { id: string };
    const { reason } = z.object({ reason: z.string().min(5).max(500) }).parse(req.body);

    await db.collection('reports').add({
      contentId:   id,
      contentType: 'generation',
      reason,
      reporterUid: uid,
      status:      'pending',
      createdAt:   new Date().toISOString(),
    });

    sendSuccess(res, { reported: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /webhooks/replicate — receives async completion notification
// Registered at app level without auth middleware
// ─────────────────────────────────────────────────────────────────────────────

export const replicateWebhookRouter = Router();

replicateWebhookRouter.post('/replicate',
  asyncHandler(async (req: Request, res: Response) => {
    // Verify webhook signature
    const secret    = process.env.REPLICATE_WEBHOOK_SECRET;
    const signature = req.headers['webhook-secret'] as string | undefined;

    if (secret && signature !== secret) {
      sendError(res, 'FORBIDDEN', 'Invalid webhook signature.', 403);
      return;
    }

    const payload = req.body as {
      id:     string;
      status: string;
      output: string | string[] | null;
      error?: string;
    };

    // Find generation by providerJobId
    const snap = await db.collection('generations')
      .where('providerJobId', '==', payload.id)
      .limit(1)
      .get();

    if (snap.empty) {
      logger.warn('Replicate webhook: generation not found', { predictionId: payload.id });
      res.status(200).json({ received: true });
      return;
    }

    const genDoc = snap.docs[0]!;
    const gen    = genDoc.data() as { userId: string; creditsUsed: number; id: string };

    if (payload.status === 'succeeded') {
      const outputUrl = Array.isArray(payload.output)
        ? payload.output[0]
        : payload.output;

      if (outputUrl) {
        const storagePath = StoragePaths.output(gen.userId, gen.id, 'output.jpg');
        const { cdnUrl, thumbUrl, hdUrl } = await downloadAndStore(outputUrl, storagePath);

        await generationService.complete(gen.id, {
          outputImageUrl: cdnUrl,
          thumbnailUrl:   thumbUrl,
          hdUrl,
        });
      }
    } else if (payload.status === 'failed') {
      await generationService.fail(gen.id, {
        code:    'REPLICATE_FAILED',
        message: payload.error ?? 'Generation failed.',
      });
      // Refund credits
      await creditsService.addCredits(
        gen.userId, gen.creditsUsed, 'refund',
        `Refund for failed generation ${gen.id}`,
        { referenceId: gen.id },
      ).catch(() => {});
    }

    res.status(200).json({ received: true });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function statusToProgress(status: GenerationStatus): number {
  const map: Record<GenerationStatus, number> = {
    queued:          5,
    processing:      40,
    face_analysis:   30,
    style_transfer:  50,
    enhancement:     70,
    upscaling:       85,
    complete:        100,
    failed:          0,
    cancelled:       0,
  };
  return map[status] ?? 0;
}

// Lazy import for circular dep avoidance
const creditsService = {
  addCredits: async (userId: string, amount: number, source: 'refund', description: string, options: { referenceId: string }) => {
    const { creditsService: cs } = await import('@/services/payment/creditsService');
    return cs.addCredits(userId, amount, source, description, options);
  },
};

export default router;
