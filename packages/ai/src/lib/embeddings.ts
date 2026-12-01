/**
 * Text-embedding helpers: a provider-neutral wrapper over the AI SDK
 * `embed`/`embedMany`, so callers never touch a provider SDK (like
 * `generateCompletion`). Defaults to OpenAI `text-embedding-3-small` (1536
 * dimensions, batched). `cosineSimilarity` is the AI SDK's own.
 */
import { embed, embedMany, cosineSimilarity, type EmbeddingModel } from 'ai';

import { getEmbeddingModel, type Provider } from './provider-registry.js';
import type { MeterContext } from './meter-hooks.js';
import { embedLocally, isLocalEmbeddingModel } from './local-embeddings.js';
import {
  maskEmbeddingInput,
  type EmbeddingPiiPosture,
} from './pii-posture.js';

export { cosineSimilarity };

const EMBED_TIMEOUT_MS = 15000;

/** Texts per local model run: bounds the memory a backfill takes. */
const LOCAL_EMBED_BATCH = 32;


/**
 * Race the caller's cancellation against the deadline, never substitute one for the
 * other.
 *
 * Without the race, a caller that passed a signal would lose the 15s deadline.
 */
function embedAbortSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(EMBED_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export interface EmbedOptions {
  /** Embedding model id; defaults to OpenAI `text-embedding-3-small`. */
  model?: string;
  /** Embedding provider; defaults to `openai`. */
  provider?: Provider;
  /** Abort signal, raced against the 15s deadline rather than replacing it. */
  signal?: AbortSignal;
  /** Retries on transient failure (default 2). */
  maxRetries?: number;
  /**
   * Meter context: the workspace and feature this call is for.
   */
  meter?: MeterContext;
  /**
   * What may cross to the embedding provider. Required, with no default: the
   * same rule `LLMRequest.pii` states, applied to the embedding vendor.
   *
   * An embedding cannot be unmasked, so there is no return trip to repair a
   * mistake: an over-masked corpus simply retrieves slightly worse. `maskIdentifiers()`
   * uses the deterministic type tokens rather than enumerated pseudonyms so an
   * atom and a later query mask identically.
   * See `lib/pii-posture.ts`.
   */
  pii: EmbeddingPiiPosture;
}

// OpenAI rejects empty strings; replace a blank with a single space so the
// output stays index-aligned with the input rather than throwing or shifting.
function nonEmpty(text: string): string {
  return text.trim().length === 0 ? ' ' : text;
}

/**
 * The longest input sent to the embedding model, in characters.
 * `text-embedding-3-small` takes 8,191 tokens, about 32,000 characters of prose.
 *
 * Input is cut to this length before masking, so the masker never scans text
 * the provider would refuse anyway.
 */
export const EMBEDDING_MAX_INPUT_CHARS = 32_000;

/** A character that can be part of an email address. */
const ADDRESS_CHAR = /[A-Za-z0-9._%+@-]/;

/**
 * `text` cut to {@link EMBEDDING_MAX_INPUT_CHARS}, before it is masked.
 *
 * The cut lands on a character that cannot be part of an address, so an address
 * is never split into a fragment the masker would miss: one across the limit is
 * dropped whole. Only a head that is one run of 32,000 address characters is cut hard.
 */
function cutForEmbedding(text: string): string {
  if (text.length <= EMBEDDING_MAX_INPUT_CHARS) return text;
  let cut = EMBEDDING_MAX_INPUT_CHARS;
  while (cut > 0 && ADDRESS_CHAR.test(text[cut]!)) cut -= 1;
  return text.slice(0, cut > 0 ? cut : EMBEDDING_MAX_INPUT_CHARS);
}

/** What one provider call is sent: the model and its options beside the input. */
interface EmbedCall {
  model: EmbeddingModel;
  maxRetries: number;
  abortSignal: AbortSignal;
}

/**
 * The provider call's model and options. Built inside the call, so a missing
 * key or a provider with no embeddings fails as the call does.
 */
function embedCall(opts: EmbedOptions): EmbedCall {
  return {
    model: getEmbeddingModel(opts.model, opts.provider),
    maxRetries: opts.maxRetries ?? 2,
    abortSignal: embedAbortSignal(opts.signal),
  };
}

/** One text's provider call, masked and cut as every input is. */
function singleCall(opts: EmbedOptions, text: string): EmbedCall & { value: string } {
  return { ...embedCall(opts), value: nonEmpty(maskEmbeddingInput(opts.pii, cutForEmbedding(text))) };
}


/**
 * Embed a batch of texts → one vector per input, index-aligned with `texts`.
 * `embedMany` auto-splits batches larger than the model's per-call limit, and
 * reports usage summed across those splits - so one row per `embedTexts` call
 * is the whole call's cost, not one split's.
 */
export async function embedTexts(
  texts: string[],
  opts: EmbedOptions
): Promise<number[][]> {
  if (texts.length === 0) return [];

  // Intra-batch dedupe: the same text always yields the same vector, so send each
  // distinct string once and fan the result out by index. Masking runs first so
  // the key is the string actually sent.
  const prepared = texts.map((t) => nonEmpty(maskEmbeddingInput(opts.pii, cutForEmbedding(t))));
  const indexByValue = new Map<string, number>();
  const distinct: string[] = [];
  const slotOf: number[] = [];
  for (const value of prepared) {
    let slot = indexByValue.get(value);
    if (slot === undefined) {
      slot = distinct.length;
      indexByValue.set(value, slot);
      distinct.push(value);
    }
    slotOf.push(slot);
  }

  // The local edition's model runs here, on this machine: no provider, no
  // spend, so no usage row (`local-embeddings.ts`). Masked the same way, so a
  // stored vector and a later query still share one space.
  if (isLocalEmbeddingModel(opts.model)) {
    const vectors: number[][] = [];
    for (let at = 0; at < distinct.length; at += LOCAL_EMBED_BATCH) {
      vectors.push(...(await embedLocally(distinct.slice(at, at + LOCAL_EMBED_BATCH))));
    }
    return slotOf.map((slot) => vectors[slot]!);
  }

  const { embeddings } = await embedMany({ ...embedCall(opts), values: distinct });
  // Re-expand to the caller's original length. `embedTexts`' contract is
  // "index-aligned with `texts`" and several call sites zip the result back
  // onto their input by position (`slice.forEach((c, j) => vecs[j])`), so a
  // shortened array would silently mis-assign vectors to atoms - far worse
  // than the cost this saves. The mapping is what makes the dedupe invisible.
  return slotOf.map((slot) => embeddings[slot]!);
}

/** Embed a single text → its vector. */
export async function embedText(
  text: string,
  opts: EmbedOptions
): Promise<number[]> {
  if (isLocalEmbeddingModel(opts.model)) {
    const [vector] = await embedLocally([nonEmpty(maskEmbeddingInput(opts.pii, cutForEmbedding(text)))]);
    return vector ?? [];
  }
  const { embedding } = await embed(singleCall(opts, text));
  return embedding;
}
