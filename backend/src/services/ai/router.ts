/**
 * AI Provider Router — backend/src/services/ai/router.ts
 *
 * Central routing logic for all AI generation requests.
 * Routes each generation job to the optimal provider based on:
 *   - Style category (anime → different models than cinematic)
 *   - User's subscription plan (pro users get better models)
 *   - Generation type (photo vs video)
 *   - Provider health / circuit breaker state
 *   - Estimated cost and latency preferences
 *
 * Provider priority (photo):
 *   yearly/4K:  InstantID (Replicate) → Stability SDXL (fallback)
 *   monthly/HD: InstantID (Replicate) → IP-Adapter (fallback)
 *   free:       SDXL (Replicate)      → Stability AI (fallback)
 *   anime:      SDXL + anime LoRA     → Stability AI (fallback)
 *
 * Provider priority (video):
 *   hug/interaction: Kling AI         → RunwayML Gen-3 (fallback)
 *   general video:   RunwayML Gen-3   → Kling AI (fallback)
 *   short clip:      Stable Video Diffusion (Replicate)
 */

import { logger, logGeneration } from '@/utils/logger';
import { AppError } from '@/utils/errorHandler';
import {
  createPhotoPrediction,
  createVideoPrediction,
  pollUntilComplete,
  type PhotoGenerationInput,
  type VideoGenerationInput,
} from './replicate';
import {
  generateImageToImage,
  type StabilityGenerationInput,
  type StabilityStylePreset,
} from './stabilityAI';
import {
  createImageToVideoTask,
  pollRunwayTaskUntilComplete,
  type RunwayImageToVideoInput,
} from './runway';
import {
  createVideoTask as createKlingVideoTask,
  pollKlingUntilComplete,
  type KlingVideoGenerationInput,
} from './kling';
import {
  buildPrompt,
  resolveStyleCategory,
  type StyleCategory,
} from './promptBuilder';
import { downloadAndStore, StoragePaths } from '@/services/storage/cdn';

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export type AIProvider =
  | 'replicate_instantid'
  | 'replicate_ipadapter'
  | 'replicate_sdxl'
  | 'replicate_facetomany'
  | 'replicate_svd'
  | 'stability_sdxl'
  | 'runway_gen3'
  | 'kling_video'
  | 'kling_image';

export interface RouteGenerationInput {
  // Job identity
  generationId:   string;
  userId:         string;
  plan:           string;
  type:           'photo' | 'video';

  // Content
  imageUrl:       string;
  secondImageUrl?: string;   // For hug / two-person videos
  templateId:     string;
  templatePrompt: string;
  userPrompt?:    string;
  userNegative?:  string;

  // Settings
  creativity:     number;
  similarity:     number;
  resolution:     'standard' | 'hd' | '4k';

  // Video-specific
  videoDuration?:  5 | 10;
  videoMode?:      'std' | 'pro';

  // Cancellation
  signal?:         AbortSignal;
}

export interface RouteGenerationResult {
  outputUrl:    string;
  thumbnailUrl: string;
  hdUrl:        string;
  provider:     AIProvider;
  durationMs:   number;
}

// ─────────────────────────────────────────────────────────────────────────────
// CIRCUIT BREAKER
// Tracks consecutive failures per provider and disables failing ones
// ─────────────────────────────────────────────────────────────────────────────

interface CircuitBreakerState {
  failures:      number;
  lastFailureAt: number;
  isOpen:        boolean;
}

const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_RESET_MS  = 5 * 60 * 1000;   // 5 minutes

const circuitBreakers = new Map<AIProvider, CircuitBreakerState>();

function isProviderHealthy(provider: AIProvider): boolean {
  const state = circuitBreakers.get(provider);
  if (!state) return true;
  if (!state.isOpen) return true;

  // Auto-reset after timeout
  if (Date.now() - state.lastFailureAt > CIRCUIT_BREAKER_RESET_MS) {
    state.isOpen   = false;
    state.failures = 0;
    return true;
  }

  return false;
}

function recordProviderFailure(provider: AIProvider): void {
  const state = circuitBreakers.get(provider) ?? {
    failures: 0, lastFailureAt: 0, isOpen: false,
  };
  state.failures++;
  state.lastFailureAt = Date.now();

  if (state.failures >= CIRCUIT_BREAKER_THRESHOLD) {
    state.isOpen = true;
    logger.warn(`Circuit breaker OPEN for provider: ${provider}`, {
      failures: state.failures,
    });
  }

  circuitBreakers.set(provider, state);
}

function recordProviderSuccess(provider: AIProvider): void {
  const state = circuitBreakers.get(provider);
  if (state) {
    state.failures = Math.max(0, state.failures - 1);
    state.isOpen   = false;
    circuitBreakers.set(provider, state);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PROVIDER SELECTION
// ─────────────────────────────────────────────────────────────────────────────

function selectPhotoProvider(
  category: StyleCategory,
  plan:     string,
  resolution: string,
): AIProvider[] {
  const isPro     = ['weekly', 'monthly', 'yearly'].includes(plan);
  const isYearly  = plan === 'yearly';

  // Anime benefits from specialised anime model
  if (category === 'anime') {
    return ['replicate_facetomany', 'replicate_sdxl', 'stability_sdxl'];
  }

  // Yearly / 4K: best quality first
  if (isYearly || resolution === '4k') {
    return ['replicate_instantid', 'replicate_ipadapter', 'stability_sdxl'];
  }

  // Pro plans: good quality, faster
  if (isPro) {
    return ['replicate_instantid', 'replicate_sdxl', 'stability_sdxl'];
  }

  // Free: SDXL (no IP-Adapter for cost reasons), Stability as fallback
  return ['replicate_sdxl', 'stability_sdxl'];
}

function selectVideoProvider(templateId: string, plan: string): AIProvider[] {
  const id  = templateId.toLowerCase();
  const isPro = ['weekly', 'monthly', 'yearly'].includes(plan);

  // Hug / interaction videos: Kling is much better than Runway for this
  if (id.includes('hug') || id.includes('dance') || id.includes('interaction')) {
    return ['kling_video', 'runway_gen3'];
  }

  // SVD (stable video diffusion) is fast and good for simple image animations
  if (id.includes('reel') || id.includes('loop') || id.includes('animated')) {
    return ['replicate_svd', 'kling_video'];
  }

  // General video: Runway for Pro, SVD for Free (cost)
  return isPro
    ? ['runway_gen3', 'kling_video', 'replicate_svd']
    : ['replicate_svd', 'runway_gen3'];
}

// ─────────────────────────────────────────────────────────────────────────────
// STABILITY STYLE PRESET MAPPER
// ─────────────────────────────────────────────────────────────────────────────

function categoryToStabilityPreset(category: StyleCategory): StabilityStylePreset {
  const map: Partial<Record<StyleCategory, StabilityStylePreset>> = {
    anime:        'anime',
    'sci-fi':     'neon-punk',
    fantasy:      'fantasy-art',
    professional: 'photographic',
    cinematic:    'cinematic',
    art:          'digital-art',
  };
  return map[category] ?? 'photographic';
}

// ─────────────────────────────────────────────────────────────────────────────
// PHOTO GENERATION
// ─────────────────────────────────────────────────────────────────────────────

async function generatePhoto(
  input:    RouteGenerationInput,
  providers: AIProvider[],
): Promise<{ outputBuffer?: Buffer; outputUrl: string; provider: AIProvider }> {

  const category = resolveStyleCategory(input.templateId);
  const prompt   = buildPrompt({
    templatePrompt: input.templatePrompt,
    styleCategory:  category,
    userPrompt:     input.userPrompt,
    userNegative:   input.userNegative,
    plan:           input.plan as 'free' | 'weekly' | 'monthly' | 'yearly',
    modelFamily:    'sdxl',
    hasFaceInput:   true,
    seed:           input.creativity,
  });

  let lastError: Error | null = null;

  for (const provider of providers) {
    if (!isProviderHealthy(provider)) {
      logger.info(`Skipping unhealthy provider: ${provider}`);
      continue;
    }

    try {
      let outputUrl: string;

      if (provider === 'stability_sdxl') {
        const stabilityInput: StabilityGenerationInput = {
          imageUrl:        input.imageUrl,
          positivePrompt:  prompt.positive,
          negativePrompt:  prompt.negative,
          creativity:      input.creativity,
          similarity:      input.similarity,
          resolution:      input.resolution,
          stylePreset:     categoryToStabilityPreset(category),
        };

        const result = await generateImageToImage(stabilityInput);
        // Stability returns base64; upload to CDN
        const storagePath = StoragePaths.output(input.userId, input.generationId, 'output.png');
        const { cdnUrl }  = await downloadAndStore(
          `data:image/png;base64,${result.imageBase64}`,
          storagePath,
        );
        outputUrl = cdnUrl;
      } else {
        // Replicate-based providers
        const modelKey = provider === 'replicate_instantid'   ? 'instantId'
          : provider === 'replicate_ipadapter'                ? 'ipAdapterFace'
          : provider === 'replicate_facetomany'               ? 'faceToMany'
          :                                                      'sdxlControlnet';

        const replicateInput: PhotoGenerationInput = {
          imageUrl:        input.imageUrl,
          positivePrompt:  prompt.positive,
          negativePrompt:  prompt.negative,
          creativity:      input.creativity,
          similarity:      input.similarity,
          resolution:      input.resolution,
          modelKey:        modelKey as never,
        };

        const prediction = await createPhotoPrediction(replicateInput, modelKey as never);
        const result     = await pollUntilComplete(prediction.predictionId, {
          signal:     input.signal,
          timeoutMs:  120_000,
          onProgress: (p) => logger.debug('Photo progress', { provider, progress: p }),
        });

        outputUrl = result.outputUrls?.[0] ?? '';
        if (!outputUrl) throw new Error('No output URL returned from Replicate');
      }

      recordProviderSuccess(provider);
      return { outputUrl, provider };
    } catch (err) {
      lastError = err as Error;
      recordProviderFailure(provider);
      logger.warn(`Provider ${provider} failed, trying next`, { error: lastError.message });
    }
  }

  throw lastError ?? new AppError('GENERATION_AI_PROVIDER_ERROR', 'All AI providers failed. Please try again.', 503);
}

// ─────────────────────────────────────────────────────────────────────────────
// VIDEO GENERATION
// ─────────────────────────────────────────────────────────────────────────────

async function generateVideo(
  input:    RouteGenerationInput,
  providers: AIProvider[],
): Promise<{ outputUrl: string; provider: AIProvider }> {

  const category = resolveStyleCategory(input.templateId);
  const prompt   = buildPrompt({
    templatePrompt: input.templatePrompt,
    styleCategory:  category,
    userPrompt:     input.userPrompt,
    plan:           input.plan as 'free' | 'weekly' | 'monthly' | 'yearly',
    modelFamily:    'flux',
    hasFaceInput:   true,
  });

  let lastError: Error | null = null;

  for (const provider of providers) {
    if (!isProviderHealthy(provider)) continue;

    try {
      let outputUrl: string;

      switch (provider) {
        case 'kling_video': {
          const klingInput: KlingVideoGenerationInput = {
            prompt:          prompt.positive,
            negativePrompt:  prompt.negative,
            imageUrl:        input.imageUrl,
            referenceUrl:    input.secondImageUrl,
            duration:        input.videoDuration ?? 5,
            aspectRatio:     '9:16',
            mode:            input.videoMode ?? 'std',
          };
          const task   = await createKlingVideoTask(klingInput);
          const result = await pollKlingUntilComplete(task.taskId, 'video', {
            signal:     input.signal,
            timeoutMs:  480_000,
            onProgress: (p) => logger.debug('Kling video progress', { progress: p }),
          });
          outputUrl = result.outputUrls?.[0] ?? '';
          break;
        }

        case 'runway_gen3': {
          const runwayInput: RunwayImageToVideoInput = {
            imageUrl:         input.imageUrl,
            motionPrompt:     prompt.positive.slice(0, 512),  // Runway has a prompt length limit
            durationSeconds:  input.videoDuration ?? 5,
          };
          const task   = await createImageToVideoTask(runwayInput);
          const result = await pollRunwayTaskUntilComplete(task.taskId, {
            signal:     input.signal,
            timeoutMs:  300_000,
            onProgress: (p) => logger.debug('Runway video progress', { progress: p }),
          });
          outputUrl = result.outputUrl ?? '';
          break;
        }

        case 'replicate_svd': {
          const svdInput: VideoGenerationInput = {
            imageUrl:         input.imageUrl,
            positivePrompt:   prompt.positive,
            durationSeconds:  input.videoDuration ?? 4,
            fps:              8,
            motionBucket:     127,
          };
          const prediction = await createVideoPrediction(svdInput, 'svd');
          const result     = await pollUntilComplete(prediction.predictionId, {
            signal:     input.signal,
            timeoutMs:  180_000,
          });
          outputUrl = result.outputUrls?.[0] ?? '';
          break;
        }

        default:
          continue;
      }

      if (!outputUrl) throw new Error(`No output URL from ${provider}`);
      recordProviderSuccess(provider);
      return { outputUrl, provider };
    } catch (err) {
      lastError = err as Error;
      recordProviderFailure(provider);
      logger.warn(`Video provider ${provider} failed`, { error: lastError.message });
    }
  }

  throw lastError ?? new AppError('GENERATION_AI_PROVIDER_ERROR', 'All video providers failed.', 503);
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN ROUTER ENTRY POINT
// ─────────────────────────────────────────────────────────────────────────────

export async function routeGeneration(
  input: RouteGenerationInput,
  opts?: {
    onProgress?: (phase: string, progress: number, provider: AIProvider | null) => void;
  },
): Promise<RouteGenerationResult> {
  const { onProgress } = opts ?? {};
  const startedAt = Date.now();

  logGeneration('started', {
    generationId: input.generationId,
    userId:       input.userId,
    provider:     'router',
  });

  onProgress?.('selecting_provider', 5, null);

  // Select provider order
  const category  = resolveStyleCategory(input.templateId);
  const providers = input.type === 'video'
    ? selectVideoProvider(input.templateId, input.plan)
    : selectPhotoProvider(category, input.plan, input.resolution);

  const availableProviders = providers.filter(isProviderHealthy);
  if (availableProviders.length === 0) {
    throw new AppError(
      'GENERATION_AI_PROVIDER_ERROR',
      'All AI providers are currently unavailable. Please try again in a few minutes.',
      503,
    );
  }

  logger.info('AI routing decision', {
    generationId: input.generationId,
    type:         input.type,
    category,
    providers:    availableProviders,
  });

  onProgress?.('uploading', 10, availableProviders[0] ?? null);

  // Execute generation
  let rawOutputUrl: string;
  let selectedProvider: AIProvider;

  if (input.type === 'video') {
    const result = await generateVideo(input, availableProviders);
    rawOutputUrl     = result.outputUrl;
    selectedProvider = result.provider;
  } else {
    const result = await generatePhoto(input, availableProviders);
    rawOutputUrl     = result.outputUrl;
    selectedProvider = result.provider;
  }

  onProgress?.('processing', 80, selectedProvider);

  // Store to our CDN
  const ext         = input.type === 'video' ? 'mp4' : 'jpg';
  const storagePath = StoragePaths.output(input.userId, input.generationId, `output.${ext}`);

  const { cdnUrl, thumbUrl, hdUrl } = await downloadAndStore(rawOutputUrl, storagePath);

  const durationMs = Date.now() - startedAt;

  logGeneration('complete', {
    generationId: input.generationId,
    userId:       input.userId,
    provider:     selectedProvider,
    durationMs,
  });

  onProgress?.('complete', 100, selectedProvider);

  return {
    outputUrl:    cdnUrl,
    thumbnailUrl: thumbUrl,
    hdUrl,
    provider:     selectedProvider,
    durationMs,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// HEALTH STATUS (for monitoring endpoints)
// ─────────────────────────────────────────────────────────────────────────────

export function getProviderHealthStatus(): Record<string, boolean> {
  const providers: AIProvider[] = [
    'replicate_instantid', 'replicate_sdxl', 'stability_sdxl',
    'runway_gen3', 'kling_video', 'replicate_svd',
  ];
  return Object.fromEntries(
    providers.map((p) => [p, isProviderHealthy(p)]),
  );
}
