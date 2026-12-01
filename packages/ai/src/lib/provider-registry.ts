import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { type EmbeddingModel } from 'ai';
import {
  OPENAI_DEFAULT_MODEL,
  OPENAI_DEFAULT_EMBEDDING_MODEL,
  ANTHROPIC_DEFAULT_MODEL,
  MODELS_BY_PROVIDER,
  type AIProvider,
} from './constants/ai-models.js';

/**
 * Alias of `AIProvider`, which is declared next to the model lists it has to
 * agree with. Kept as the exported name because it is what the rest of the
 * package (and the backend) imports.
 */
export type Provider = AIProvider;

/**
 * Model configurations for each provider.
 * These are the default models used for text generation.
 */
const MODEL_CONFIG: Record<Provider, { model: string }> = {
  openai: { model: OPENAI_DEFAULT_MODEL },
  anthropic: { model: ANTHROPIC_DEFAULT_MODEL },
};

// Lazy-initialized provider instances
const providers: Partial<Record<Provider, ReturnType<typeof createOpenAI | typeof createAnthropic>>> = {};

/**
 * Get or create a provider instance.
 * Uses lazy initialization to avoid errors when API keys are missing.
 */
function getProvider(name: Provider) {
  if (!providers[name]) {
    switch (name) {
      case 'openai': {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey || apiKey.trim() === '') {
          throw new Error('OPENAI_API_KEY environment variable is not set');
        }
        providers[name] = createOpenAI({ apiKey });
        break;
      }
      case 'anthropic': {
        const apiKey = process.env.ANTHROPIC_API_KEY;
        if (!apiKey || apiKey.trim() === '') {
          throw new Error('ANTHROPIC_API_KEY environment variable is not set');
        }
        providers[name] = createAnthropic({ apiKey });
        break;
      }
    }
  }
  return providers[name]!;
}

/**
 * Resolve the concrete provider + model name a text request will use, without
 * instantiating a provider (no API key required).
 */
export function resolveModelSelection(request: {
  model?: string;
  provider?: Provider;
}): { provider: Provider; model: string } {
  const provider = request.provider ?? 'openai';
  return { provider, model: request.model ?? MODEL_CONFIG[provider].model };
}

/**
 * Get a language model instance for text generation.
 * @param provider - The AI provider to use (defaults to 'openai')
 * @returns A language model instance compatible with Vercel AI SDK
 */
export function getModel(provider: Provider = 'openai') {
  const p = getProvider(provider);
  const config = MODEL_CONFIG[provider];
  return p(config.model);
}

/**
 * Get a text-embedding model instance (Vercel AI SDK `EmbeddingModel`) for use
 * with `embed` / `embedMany`. Defaults to OpenAI `text-embedding-3-small`.
 * Anthropic has no first-party embeddings API, so `openai` is the default (and
 * only guaranteed) provider; a provider without `.textEmbeddingModel` throws.
 * @param model - Embedding model id (defaults to the OpenAI small model)
 * @param provider - Embedding provider (defaults to 'openai')
 */
export function getEmbeddingModel(
  model: string = OPENAI_DEFAULT_EMBEDDING_MODEL,
  provider: Provider = 'openai'
): EmbeddingModel {
  const p = getProvider(provider) as {
    textEmbeddingModel?: (m: string) => EmbeddingModel;
  };
  if (typeof p.textEmbeddingModel !== 'function') {
    throw new Error(`Provider "${provider}" does not support text embeddings`);
  }
  return p.textEmbeddingModel(model);
}

/**
 * Get a model with automatic fallback to other providers.
 * Useful for reliability when primary provider is unavailable.
 * @param primary - Primary provider to try first
 * @param fallbacks - List of fallback providers
 * @returns A language model instance from the first available provider
 */
export function getModelWithFallback(
  primary: Provider = 'openai',
  fallbacks: Provider[] = ['anthropic']
): ReturnType<typeof getModel> {
  try {
    return getModel(primary);
  } catch {
    for (const fallback of fallbacks) {
      try {
        console.warn(`Primary provider ${primary} failed, falling back to ${fallback}`);
        return getModel(fallback);
      } catch {
        continue;
      }
    }
    // The local edition runs with no key by design:
    // recall and capture need none, so the one thing that stops is the chat,
    // and the person is told how to turn it on rather than which vendor failed.
    if (process.env.HARBOR_EDITION === 'local') throw new Error(LOCAL_NO_KEY_MESSAGE);
    throw new Error(`All providers failed. Primary: ${primary}, Fallbacks: ${fallbacks.join(', ')}`);
  }
}

/** What the local edition's chat says when it has no AI key to answer with. */
export const LOCAL_NO_KEY_MESSAGE =
  'Chat needs an AI key, and this Harbor runs without one. To turn it on, run `harbor local keys` in a terminal ' +
  'and paste an OpenAI or Anthropic key. Your rules reach your coding agents without one.';

/**
 * Check if a provider is available (API key is set).
 * @param provider - The provider to check
 * @returns True if the provider's API key is configured
 */
export function isProviderAvailable(provider: Provider): boolean {
  switch (provider) {
    case 'openai':
      return !!process.env.OPENAI_API_KEY;
    case 'anthropic':
      return !!process.env.ANTHROPIC_API_KEY;
    default:
      return false;
  }
}

/**
 * Get a model instance by explicit model name.
 * Useful when you need a specific model like 'gpt-4o' or 'claude-sonnet-5'.
 *
 * Validates the model against the given provider's own list, not the flat
 * union of all providers, so a provider/model mismatch fails here with a clear
 * message instead of surfacing later as a vendor error.
 * @param modelName - The full model name (e.g., 'gpt-4o', 'claude-sonnet-5')
 * @param provider - The AI provider (defaults to 'openai')
 * @returns A language model instance for the specified model
 * @throws Error if this provider does not serve this model
 */
export function getModelByName(modelName: string, provider: Provider = 'openai') {
  const allowed = MODELS_BY_PROVIDER[provider];
  if (!allowed.includes(modelName)) {
    throw new Error(
      `Invalid model "${modelName}" for provider "${provider}". Must be one of: ${allowed.join(', ')}`
    );
  }
  const p = getProvider(provider);
  return p(modelName);
}

