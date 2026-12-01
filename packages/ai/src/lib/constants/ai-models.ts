/**
 * The model ids Harbor calls. Code names a model through these constants, never
 * as a string. Only ids something calls belong here: an id kept "in case" is a
 * model nobody has checked against the injection harness.
 */

// OpenAI
export const GPT_4O = 'gpt-4o';
// The recall reader's model (KG_RERANK_MODEL), pinned to a snapshot so a
// judgement bar calibrated on it does not drift.
export const GPT_4_1_MINI = 'gpt-4.1-mini-2025-04-14';
export const GPT_4O_MINI = 'gpt-4o-mini';

/** OpenAI embeddings: 1536-dim and batched. */
export const OPENAI_DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';

// Anthropic. These ids carry no date suffix: they are complete as written.
export const CLAUDE_SONNET_5 = 'claude-sonnet-5';
/** The hosted PR reviewer's model and its checker's (`review_model` in infra/environments/prod). */
export const CLAUDE_SONNET_5_5 = 'claude-sonnet-5-5';
/**
 * The cheapest current model, for high-volume classification. Thinking is
 * adaptive and always on; pass `effort` to keep it short. It rejects a
 * non-default `temperature`.
 */
export const CLAUDE_HAIKU_5_5 = 'claude-haiku-5-5';
export const CLAUDE_HAIKU_4_5 = 'claude-haiku-4-5-20251001';

/** Default OpenAI model: reliable over many tool-calling steps. */
export const OPENAI_DEFAULT_MODEL = GPT_4O;

/**
 * Default Anthropic model, and the fallback when OpenAI fails. Haiku 4.5, not
 * 5.5: callers on this path may pass a `temperature`, which 5.5 rejects.
 */
export const ANTHROPIC_DEFAULT_MODEL = CLAUDE_HAIKU_4_5;

/** The providers this package can talk to. `Provider` in `provider-registry.ts` is this union. */
export const AI_PROVIDERS = ['openai', 'anthropic'] as const;
export type AIProvider = (typeof AI_PROVIDERS)[number];

/** Narrow an arbitrary provider string (a request field, a stored row). */
export function isAIProvider(value: string): value is AIProvider {
  return (AI_PROVIDERS as readonly string[]).includes(value);
}

export const OPENAI_MODELS = [GPT_4O, GPT_4_1_MINI, GPT_4O_MINI] as const;

export const ANTHROPIC_MODELS = [CLAUDE_SONNET_5, CLAUDE_SONNET_5_5, CLAUDE_HAIKU_5_5, CLAUDE_HAIKU_4_5] as const;

/**
 * Which model ids each provider will answer for. `getModelByName` checks a
 * name against this, so a model from the wrong provider is turned away when it
 * is picked, not at the vendor.
 */
export const MODELS_BY_PROVIDER: Record<AIProvider, readonly string[]> = {
  openai: OPENAI_MODELS,
  anthropic: ANTHROPIC_MODELS,
};

export const ALL_MODELS = [...OPENAI_MODELS, ...ANTHROPIC_MODELS] as const;
