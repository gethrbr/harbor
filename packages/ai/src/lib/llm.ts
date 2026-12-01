import { generateText, Output, type SystemModelMessage } from 'ai';
import type { z } from 'zod';
import {
  getModel,
  getModelByName,
  resolveModelSelection,
  type Provider,
} from './provider-registry.js';
import type { MeterContext } from './meter-hooks.js';
import {
  maskOptionalPrompt,
  maskPrompt,
  unmaskResult,
  unmaskResultObject,
  type PiiPosture,
} from './pii-posture.js';
import { operationPromptCacheKey } from './prompt-cache-key.js';

/**
 * Get the appropriate model for an LLM request.
 * If a custom model name is provided, uses that; otherwise uses the provider default.
 */
function getRequestModel(request: { model?: string; provider?: Provider }) {
  if (request.model) {
    return getModelByName(request.model, request.provider);
  }
  return getModel(request.provider);
}

/**
 * The OpenAI prompt-cache routing key for a call, or `undefined` when the
 * provider needs none.
 *
 * `@ai-sdk/openai` posts to `/v1/responses`, where routing is best-effort unless
 * the request names a key; with one, prefix reuse lands far more reliably.
 *
 * Keyed on (feature, workspace) rather than per call: a routing key groups a
 * prefix lineage, and every call for one feature sends the same system prompt.
 * `undefined` when the caller passed no meter context, since there is nothing to
 * group by. See `lib/prompt-cache-key.ts`.
 */
function cacheRoutingOptions(
  request: { model?: string; provider?: Provider; meter?: MeterContext },
): { openai: { promptCacheKey: string } } | undefined {
  const { provider } = resolveModelSelection(request);
  if (provider !== 'openai' || !request.meter) return undefined;
  return {
    openai: {
      promptCacheKey: operationPromptCacheKey({
        feature: request.meter.feature,
        workspaceId: request.meter.workspaceId,
      }),
    },
  };
}

/**
 * The masked system prompt, as a message that carries an Anthropic cache
 * breakpoint. Anthropic caches only up to an explicit `cache_control` marker;
 * `cacheRoutingOptions` covers OpenAI. Each provider reads only its own key in
 * `providerOptions`, so this is set without checking the provider.
 *
 * A prefix under the model's minimum (512 tokens on Haiku 5.5, 1,024 on Sonnet
 * 5) is not cached and costs nothing extra. Above it the first call pays 1.25x
 * on the prefix and each call within 5 minutes pays 0.1x. An empty prompt is
 * dropped: Anthropic rejects a marker on an empty text block. Calls sent at the
 * same moment all miss, so a caller that fans out sends one call first.
 */
function cachedSystem(
  pii: PiiPosture,
  systemPrompt: string | undefined
): SystemModelMessage | undefined {
  const content = maskOptionalPrompt(pii, systemPrompt);
  if (!content) return undefined;
  return {
    role: 'system',
    content,
    providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
  };
}


/**
 * Request parameters for LLM operations.
 */
export interface LLMRequest {
  /** The prompt to send to the model */
  prompt: string;
  /** Optional system prompt for context */
  systemPrompt?: string;
  /** AI provider to use (defaults to 'openai') */
  provider?: Provider;
  /** Custom model name to use (overrides provider default, e.g., 'gpt-4o', 'gpt-4.1-nano') */
  model?: string;
  /** Maximum tokens to generate */
  maxTokens?: number;
  /** Temperature for randomness (0-2, lower is more deterministic) */
  temperature?: number;
  /** Abort signal for cancellation */
  signal?: AbortSignal;
  /**
   * Meter context: the workspace and feature this call is for.
   */
  meter?: MeterContext;
  /**
   * What may cross to the inference provider. Required, with no default.
   *
   * `maskWith(ctx)` has this function mask `prompt` and `systemPrompt` on the
   * way out and unmask the result on the way back; the caller does not mask.
   * `attestNoThirdPartyText(why)` states that there is nothing to mask, in a
   * sentence a reviewer checks.
   *
   * There is no third option and no default, so a new call site does not build
   * until someone decides.
   * See `lib/pii-posture.ts`.
   */
  pii: PiiPosture;
}

/**
 * Standardized response from LLM operations.
 */
export interface LLMResponse {
  /** Generated text content */
  text: string;
  /** Token usage statistics */
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

/**
 * Generate a text completion (non-streaming).
 *
 * @example
 * ```typescript
 * const result = await generateCompletion({ prompt: 'Summarize this task: ...', provider: 'openai' });
 * process.stdout.write(result.text);
 * ```
 */
export async function generateCompletion(request: LLMRequest): Promise<LLMResponse> {
  const result = await generateText({
    model: getRequestModel(request),
    providerOptions: cacheRoutingOptions(request),
    system: cachedSystem(request.pii, request.systemPrompt),
    prompt: maskPrompt(request.pii, request.prompt),
    maxOutputTokens: request.maxTokens,
    temperature: request.temperature,
    abortSignal: request.signal,
  });

  // `totalUsage`, not `usage`: `usage` is only the last step in AI SDK v6, so it
  // would under-meter silently if `tools` were ever added to this helper.
  // A backend architecture test holds this.
  const usage = {
    inputTokens: result.totalUsage.inputTokens ?? 0,
    outputTokens: result.totalUsage.outputTokens ?? 0,
    totalTokens: result.totalUsage.totalTokens ?? 0,
  };


  return { text: unmaskResult(request.pii, result.text), usage };
}

/**
 * Request parameters for structured object generation using Zod schemas.
 * The generic `S` is the Zod schema type; the output type is inferred via `z.infer<S>`.
 */
export interface StructuredObjectRequest<S extends z.ZodType> extends Omit<LLMRequest, 'prompt'> {
  /** The prompt to send to the model */
  prompt: string;
  /** Zod schema defining the expected output structure */
  schema: S;
  /** Optional name hint for the schema (used by some providers) */
  schemaName?: string;
  /** Optional description of what the schema represents */
  schemaDescription?: string;
  /**
   * How much a Claude 5 model thinks before it answers. Anthropic only, and
   * ignored for every other provider. Setting it also turns adaptive thinking
   * on; omitted, the call sends no thinking settings at all.
   */
  effort?: 'low' | 'medium' | 'high';
}

/**
 * Anthropic's options for a structured call that sets `effort`. A `type`, not an
 * `interface`: `providerOptions` is an index-signature record, and only a type
 * alias is assignable to one.
 */
type AnthropicEffortOptions = {
  anthropic: {
    effort: 'low' | 'medium' | 'high';
    thinking: { type: 'adaptive' };
    structuredOutputMode: 'outputFormat';
  };
};

/**
 * `cacheRoutingOptions`, or Anthropic's `effort` when the caller set one. The two
 * never meet: the routing key is OpenAI's and `effort` is Anthropic's.
 *
 * `effort` comes with adaptive thinking and native structured output
 * (`outputFormat`). For a model id it does not know (every Claude 5 model, at
 * 3.0.x), `@ai-sdk/anthropic` otherwise falls back to a `json` tool and
 * `tool_choice: any`, and a forced tool call cannot think first. Even then the
 * effort decides whether the model thinks.
 */
function structuredProviderOptions<S extends z.ZodType>(
  request: StructuredObjectRequest<S>,
): AnthropicEffortOptions | { openai: { promptCacheKey: string } } | undefined {
  const { provider } = resolveModelSelection(request);
  if (provider === 'anthropic' && request.effort) {
    return {
      anthropic: {
        effort: request.effort,
        thinking: { type: 'adaptive' },
        structuredOutputMode: 'outputFormat',
      },
    };
  }
  return cacheRoutingOptions(request);
}

/**
 * Generate a structured object with the AI SDK's `generateObject`, which uses
 * constrained decoding or JSON mode instead of parsing generated text.
 *
 * @example
 * ```typescript
 * const MySchema = z.object({ name: z.string() });
 * const result = await generateStructuredObject({ prompt: 'Generate a workflow...', schema: MySchema, provider: 'openai' });
 * // result.data is typed as { name: string }
 * ```
 */
export async function generateStructuredObject<S extends z.ZodType>(
  request: StructuredObjectRequest<S>
): Promise<{ data: z.infer<S>; usage: LLMResponse['usage'] }> {
  const result = await generateText({
    model: getRequestModel(request),
    providerOptions: structuredProviderOptions(request),
    output: Output.object({
      schema: request.schema,
      name: request.schemaName,
      description: request.schemaDescription,
    }),
    system: cachedSystem(request.pii, request.systemPrompt),
    prompt: maskPrompt(request.pii, request.prompt),
    maxOutputTokens: request.maxTokens,
    temperature: request.temperature,
    abortSignal: request.signal,
  });

  // See `generateCompletion` for why this reads `totalUsage`. It matters more here:
  // the schema rides along as a tool, so this call could become multi-step.
  const usage = {
    inputTokens: result.totalUsage.inputTokens ?? 0,
    outputTokens: result.totalUsage.outputTokens ?? 0,
    totalTokens: result.totalUsage.totalTokens ?? 0,
  };


  // Unmasked here, not at the call site. Every field of a structured result is a
  // candidate for durable storage, and a pseudonym that reaches storage is
  // unresolvable because the map dies with this request. It also keeps callers'
  // verbatim-quote guards meaningful: they compare model output against the raw
  // source text.
  return {
    data: unmaskResultObject(request.pii, result.output) as z.infer<S>,
    usage,
  };
}
