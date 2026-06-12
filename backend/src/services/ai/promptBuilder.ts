/**
 * Prompt Builder — backend/src/services/ai/promptBuilder.ts
 *
 * Constructs the final generation prompt from multiple sources:
 *   1. Base template prompt (from Firestore templates collection)
 *   2. User's custom freeform prompt addition
 *   3. Style-specific enhancement tokens (lighting, camera, mood)
 *   4. Face consistency tokens (for IP-Adapter / face preservation)
 *   5. Plan-based quality boosters (pro users get richer prompts)
 *   6. Negative prompts (per-category + global safety + user additions)
 *
 * The builder is deterministic — same inputs always produce the same
 * prompt, which matters for reproducibility and moderation.
 */

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

export interface PromptBuildInput {
  /** Raw template prompt from the style definition */
  templatePrompt:   string;
  /** Style category — controls enhancement token set */
  styleCategory:    StyleCategory;
  /** User's optional freeform additions */
  userPrompt?:      string;
  /** User's optional negative additions */
  userNegative?:    string;
  /** Plan tier — unlocks richer quality tokens */
  plan?:            'free' | 'weekly' | 'monthly' | 'yearly';
  /** Model family — some models use different token syntax */
  modelFamily?:     'sdxl' | 'sd15' | 'flux' | 'dall-e';
  /** Whether this is a face-based generation (adds face tokens) */
  hasFaceInput?:    boolean;
  /** Seed for deterministic enhancement selection */
  seed?:            number;
}

export interface BuiltPrompt {
  positive:        string;
  negative:        string;
  /** Parsed token arrays for providers that accept them separately */
  positiveTokens:  string[];
  negativeTokens:  string[];
  /** For debugging / display in moderation tools */
  components: {
    template:     string;
    styleTokens:  string[];
    qualityTokens: string[];
    userAddition: string;
    faceTokens:   string[];
  };
}

export type StyleCategory =
  | 'fantasy'
  | 'anime'
  | 'sci-fi'
  | 'historical'
  | 'professional'
  | 'viral'
  | 'romantic'
  | 'horror'
  | 'nature'
  | 'sport'
  | 'cinematic'
  | 'art'
  | 'general';

// ─────────────────────────────────────────────────────────────────────────────
// STYLE ENHANCEMENT TOKENS
// These add the specific aesthetic fingerprint of each category.
// ─────────────────────────────────────────────────────────────────────────────

const STYLE_TOKENS: Record<StyleCategory, string[]> = {
  fantasy: [
    'epic fantasy lighting',
    'dramatic volumetric god rays',
    'magical particle effects',
    'ornate detailed armor and clothing',
    'HDR cinematic color grading',
  ],
  anime: [
    'anime art style',
    'cel shading',
    'vibrant saturated colors',
    'clean line art',
    'expressive eyes and features',
    'manga aesthetic',
  ],
  'sci-fi': [
    'cyberpunk neon lighting',
    'futuristic HUD elements',
    'holographic overlays',
    'blue and purple color palette',
    'advanced technology background',
    'dystopian atmosphere',
  ],
  historical: [
    'oil painting aesthetic',
    'period-accurate costume details',
    'classical portrait lighting',
    'Renaissance composition',
    'aged texture and patina',
    'royal court setting',
  ],
  professional: [
    'professional studio lighting',
    'clean corporate background',
    'sharp business attire',
    'confident executive pose',
    'headshot photography quality',
    'LinkedIn professional portrait',
  ],
  viral: [
    'Instagram aesthetic',
    'perfect golden hour lighting',
    'lifestyle photography',
    'vibrant and saturated colors',
    'trendy filters',
    'social media ready composition',
  ],
  romantic: [
    'soft bokeh background',
    'warm golden light',
    'dreamy atmosphere',
    'floral and nature elements',
    'cinematic couple lighting',
    'vintage film grain',
  ],
  horror: [
    'eerie dramatic shadows',
    'desaturated color palette',
    'fog and mist atmosphere',
    'dark dramatic lighting',
    'gothic architecture background',
    'unsettling uncanny atmosphere',
  ],
  nature: [
    'natural outdoor lighting',
    'lush environmental details',
    'wildlife photography aesthetic',
    'golden hour sunlight',
    'National Geographic composition',
    'documentary photography style',
  ],
  sport: [
    'dynamic action shot composition',
    'stadium lighting',
    'motion blur on background',
    'athletic intensity',
    'sports photography editorial style',
    'dramatic low angle',
  ],
  cinematic: [
    'anamorphic lens flares',
    'cinematic letterbox format',
    'movie still quality',
    'Hollywood production lighting',
    'depth of field bokeh',
    'film color grading LUT',
  ],
  art: [
    'museum quality fine art',
    'masterful brushwork',
    'gallery exhibition lighting',
    'artistic composition',
    'contemporary art aesthetic',
    'fine art photography',
  ],
  general: [
    'professional photography',
    'studio lighting',
    'sharp focus',
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// QUALITY TOKENS — plan-gated (better tokens → better output quality)
// ─────────────────────────────────────────────────────────────────────────────

const QUALITY_TOKENS_FREE = [
  'high quality',
  'detailed',
  'sharp focus',
];

const QUALITY_TOKENS_PRO = [
  'ultra high resolution',
  'masterpiece',
  '8K ultra detailed',
  'photorealistic',
  'ray tracing',
  'subsurface scattering skin',
  'hyperdetailed',
  'professional color grading',
  'depth of field',
  'natural skin texture',
];

const QUALITY_TOKENS_YEARLY = [
  ...QUALITY_TOKENS_PRO,
  'award winning photography',
  'shot on ARRI Alexa 35',
  'f/1.4 aperture',
  'Kodak Portra 400 film grain',
  'perfect facial symmetry',
  'studio grade retouching',
];

// ─────────────────────────────────────────────────────────────────────────────
// FACE CONSISTENCY TOKENS — improves face preservation with IP-Adapter models
// ─────────────────────────────────────────────────────────────────────────────

const FACE_TOKENS = [
  'consistent facial features',
  'same person',
  'face preservation',
  'accurate likeness',
  'facial identity preserved',
];

// ─────────────────────────────────────────────────────────────────────────────
// NEGATIVE PROMPTS
// ─────────────────────────────────────────────────────────────────────────────

const GLOBAL_NEGATIVE = [
  'blurry',
  'out of focus',
  'low resolution',
  'pixelated',
  'jpeg artifacts',
  'compression artifacts',
  'watermark',
  'signature',
  'text overlay',
  'caption',
  'logo',
  'extra limbs',
  'extra fingers',
  'missing limbs',
  'deformed hands',
  'mutated anatomy',
  'bad anatomy',
  'disfigured face',
  'malformed eyes',
  'crossed eyes',
  'ugly',
  'disgusting',
  'worst quality',
  'low quality',
  'normal quality',
  'boring',
  'flat lighting',
  'overexposed',
  'underexposed',
  'grain noise',
  'color banding',
  'washed out',
];

const CATEGORY_NEGATIVE: Partial<Record<StyleCategory, string[]>> = {
  fantasy: [
    'modern clothing',
    'contemporary setting',
    'smartphones',
    'cars',
    'contemporary buildings',
  ],
  anime: [
    'photorealistic',
    'hyperrealistic',
    'western art style',
    '3D render',
  ],
  'sci-fi': [
    'medieval',
    'fantasy',
    'nature',
    'rustic',
  ],
  professional: [
    'casual clothing',
    'busy background',
    'unflattering angle',
    'harsh shadows',
    'red eye',
  ],
  horror: [
    'cheerful',
    'bright colors',
    'happy',
    'sunlit',
  ],
};

const SAFETY_NEGATIVE = [
  'nsfw',
  'nude',
  'explicit content',
  'violence',
  'gore',
  'blood',
  'disturbing content',
];

// ─────────────────────────────────────────────────────────────────────────────
// SANITISE USER INPUT
// Strips injection attempts and normalises
// ─────────────────────────────────────────────────────────────────────────────

function sanitiseUserInput(text: string): string {
  return text
    .replace(/[<>{}]/g, '')              // Strip potential template injection
    .replace(/\b(nsfw|nude|explicit|porn|sex)\b/gi, '')  // Strip explicit keywords
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);                       // Hard cap
}

// ─────────────────────────────────────────────────────────────────────────────
// SELECT STYLE TOKENS
// Picks 3 tokens from the category set (deterministic via seed)
// ─────────────────────────────────────────────────────────────────────────────

function selectStyleTokens(category: StyleCategory, seed = 0): string[] {
  const tokens = STYLE_TOKENS[category] ?? STYLE_TOKENS.general;
  // Always include the first 2 (most defining), then pick 1 more by seed
  const extras = tokens.slice(2);
  const picked = extras[seed % extras.length];
  const base   = tokens.slice(0, 2);
  return picked ? [...base, picked] : base;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET QUALITY TOKENS BY PLAN
// ─────────────────────────────────────────────────────────────────────────────

function getQualityTokens(plan?: string): string[] {
  if (plan === 'yearly') return QUALITY_TOKENS_YEARLY;
  if (plan === 'monthly' || plan === 'weekly') return QUALITY_TOKENS_PRO;
  return QUALITY_TOKENS_FREE;
}

// ─────────────────────────────────────────────────────────────────────────────
// BUILD NEGATIVE PROMPT
// ─────────────────────────────────────────────────────────────────────────────

function buildNegativePrompt(
  category:     StyleCategory,
  userNegative?: string,
): string[] {
  const tokens = [
    ...SAFETY_NEGATIVE,
    ...GLOBAL_NEGATIVE,
    ...(CATEGORY_NEGATIVE[category] ?? []),
  ];

  if (userNegative) {
    const sanitised = sanitiseUserInput(userNegative);
    if (sanitised) tokens.push(sanitised);
  }

  // Deduplicate
  return [...new Set(tokens)];
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN BUILD FUNCTION
// ─────────────────────────────────────────────────────────────────────────────

export function buildPrompt(input: PromptBuildInput): BuiltPrompt {
  const {
    templatePrompt,
    styleCategory,
    userPrompt,
    userNegative,
    plan = 'free',
    modelFamily = 'sdxl',
    hasFaceInput = true,
    seed = 0,
  } = input;

  // 1. Sanitise user additions
  const sanitisedUser = userPrompt ? sanitiseUserInput(userPrompt) : '';

  // 2. Select style enhancement tokens
  const styleTokens   = selectStyleTokens(styleCategory, seed);

  // 3. Quality tokens based on plan
  const qualityTokens = getQualityTokens(plan);

  // 4. Face tokens (for models that benefit from them)
  const faceTokens    = hasFaceInput && modelFamily !== 'dall-e'
    ? FACE_TOKENS.slice(0, 3)
    : [];

  // 5. Assemble positive prompt
  // Order matters: subject first, then style descriptors, then quality
  const positiveTokens = [
    templatePrompt.trim(),
    ...(sanitisedUser ? [sanitisedUser] : []),
    ...styleTokens,
    ...qualityTokens,
    ...faceTokens,
  ].filter(Boolean);

  const positive = positiveTokens.join(', ');

  // 6. Build negative prompt
  const negativeTokens = buildNegativePrompt(styleCategory, userNegative);
  const negative       = negativeTokens.join(', ');

  return {
    positive,
    negative,
    positiveTokens,
    negativeTokens,
    components: {
      template:     templatePrompt,
      styleTokens,
      qualityTokens,
      userAddition: sanitisedUser,
      faceTokens,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// TRUNCATE TO TOKEN BUDGET (SDXL max ~77 tokens per chunk)
// Most tokenisers give ~0.75 tokens per word as a rough heuristic
// ─────────────────────────────────────────────────────────────────────────────

export function truncateToTokenBudget(
  prompt:     string,
  maxTokens:  number = 75,
): string {
  const words    = prompt.split(',').map((t) => t.trim()).filter(Boolean);
  const budget   = maxTokens * 1.33;     // words * 1.33 ≈ token count
  const selected: string[] = [];
  let   count    = 0;

  for (const word of words) {
    const wordCount = word.split(' ').length;
    if (count + wordCount > budget) break;
    selected.push(word);
    count += wordCount;
  }

  return selected.join(', ');
}

// ─────────────────────────────────────────────────────────────────────────────
// STYLE CATEGORY RESOLVER
// Maps templateId patterns to a StyleCategory
// ─────────────────────────────────────────────────────────────────────────────

export function resolveStyleCategory(templateId: string): StyleCategory {
  const id = templateId.toLowerCase();
  if (id.includes('anime') || id.includes('manga') || id.includes('ninja'))    return 'anime';
  if (id.includes('cyber') || id.includes('sci') || id.includes('robot'))      return 'sci-fi';
  if (id.includes('warrior') || id.includes('fantasy') || id.includes('elf'))  return 'fantasy';
  if (id.includes('mughal') || id.includes('royal') || id.includes('empire'))  return 'historical';
  if (id.includes('ceo') || id.includes('professional') || id.includes('exec')) return 'professional';
  if (id.includes('horror') || id.includes('zombie') || id.includes('demon'))  return 'horror';
  if (id.includes('wedding') || id.includes('romantic') || id.includes('love')) return 'romantic';
  if (id.includes('viral') || id.includes('glow') || id.includes('reel'))       return 'viral';
  if (id.includes('sport') || id.includes('athlete'))                            return 'sport';
  if (id.includes('cinema') || id.includes('movie') || id.includes('film'))     return 'cinematic';
  return 'general';
}
