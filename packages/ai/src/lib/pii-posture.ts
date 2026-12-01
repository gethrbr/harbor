/**
 * The PII posture: a required decision on every call that reaches an inference
 * provider. `LLMRequest.pii` and `EmbedOptions.pii` have no default, so a new
 * call site does not compile until it declares what may cross the wire.
 *
 * `{ posture: 'mask' }` makes the chokepoint mask the prompts on the way out and
 * unmask the result on the way back, in one function, because the pseudonym map
 * is per call and a pseudonym that reaches storage can never be resolved.
 * `attested` covers calls with no third-party text; it takes a written reason,
 * and `pii-posture-ratchet.test.ts` counts every such call site.
 */

import { maskForEmbedding } from './pii-detect.js';
import { PIIMaskingContext } from './pii-masking.js';
import { redactSecretsInString } from './secret-patterns.js';

/**
 * The claim that a call carries nothing a masker would act on. Shared by both
 * posture unions because the claim is identical whether the call generates text
 * or a vector - only the masking arms differ.
 */
export interface PiiAttestation {
  readonly posture: 'attested';
  readonly claim: 'no-third-party-text';
  /** Why. Read by a human in review; a blank one throws. */
  readonly why: string;
}

/**
 * What may cross to a text-generation provider.
 *
 * `mask` carries the context so the chokepoint can run the round trip. The
 * context need not have anyone registered: a bare one still masks third-party
 * emails, routable IPs and phone numbers, which is the client-data case.
 * Registering people in the workspace additionally turns their names into stable
 * pseudonyms.
 */
export type PiiPosture =
  | { readonly posture: 'mask'; readonly context: PIIMaskingContext }
  | PiiAttestation;

/**
 * What may cross to an embedding provider. A separate union because the mask
 * arm is a different operation, not a different setting.
 *
 * An embedding is irreversible, so there is no unmask step. Per-request
 * pseudonyms would make the same person embed differently across requests and
 * silently degrade retrieval. `mask-identifiers` uses deterministic type
 * tokens (`<email>`, `<ip>`, `<phone>`) instead.
 */
export type EmbeddingPiiPosture =
  | { readonly posture: 'mask-identifiers' }
  | PiiAttestation;

/** Mask this call's text through `context`, and unmask what comes back. */
export function maskWith(context: PIIMaskingContext): PiiPosture {
  return { posture: 'mask', context };
}

/** Collapse personal identifiers to stable type tokens before embedding. */
export function maskIdentifiers(): EmbeddingPiiPosture {
  return { posture: 'mask-identifiers' };
}

/**
 * Declare that this call sends no third-party text.
 *
 * @param why A sentence a reviewer can check. Blank is rejected: an
 *   unexplained attestation is indistinguishable from a forgotten one, which is
 *   the exact failure the required parameter exists to prevent.
 */
export function attestNoThirdPartyText(why: string): PiiAttestation {
  if (!why || why.trim().length === 0) {
    throw new Error(
      'attestNoThirdPartyText requires a reason - an unexplained attestation is a forgotten one'
    );
  }
  return { posture: 'attested', claim: 'no-third-party-text', why };
}

// ─────────────────────────────────────────────────────────────────────────────
// The chokepoint's half. Used by `llm.ts` and `embeddings.ts`, not by callers.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mask outbound text according to the posture, then redact credentials
 * regardless of it: a stack trace or tool result can carry a token without
 * carrying a person. Under `mask` the redaction runs twice, which is harmless
 * because `redactSecretsInString` is idempotent.
 */
export function maskPrompt(pii: PiiPosture, text: string): string {
  return redactSecretsInString(maskTextByPosture(pii, text)).text;
}

/** The posture switch alone. Never call this without the secret gate. */
function maskTextByPosture(pii: PiiPosture, text: string): string {
  switch (pii.posture) {
    case 'mask':
      return pii.context.maskText(text);
    case 'attested':
      return text;
    default: {
      const unhandled: never = pii;
      void unhandled;
      return text;
    }
  }
}

/** `maskPrompt` for the optional `systemPrompt` field. */
export function maskOptionalPrompt(
  pii: PiiPosture,
  text: string | undefined
): string | undefined {
  return text === undefined ? undefined : maskPrompt(pii, text);
}

/**
 * Restore real values in text coming BACK from the model.
 *
 * DP5: before anything durable, not merely before display.
 */
export function unmaskResult(pii: PiiPosture, text: string): string {
  switch (pii.posture) {
    case 'mask':
      return pii.context.unmaskText(text);
    case 'attested':
      return text;
    default: {
      const unhandled: never = pii;
      void unhandled;
      return text;
    }
  }
}

/** `unmaskResult` over every string leaf of a structured result. */
export function unmaskResultObject(pii: PiiPosture, value: unknown): unknown {
  switch (pii.posture) {
    case 'mask':
      return pii.context.unmaskObject(value);
    case 'attested':
      return value;
    default: {
      const unhandled: never = pii;
      void unhandled;
      return value;
    }
  }
}

/**
 * Mask one embedding input.
 *
 * One-way. Nothing downstream can undo this and nothing can detect that it
 * happened, so the type-token vocabulary has to be right the first time.
 *
 * Credentials are redacted here as well, under both postures. A vector built
 * from a live token is the worst version of this problem: the secret reached a
 * second vendor, the corpus keeps it, and there is no artefact to grep.
 */
export function maskEmbeddingInput(
  pii: EmbeddingPiiPosture,
  text: string
): string {
  return redactSecretsInString(maskEmbeddingByPosture(pii, text)).text;
}

/** The posture switch alone. Never call this without the secret gate. */
function maskEmbeddingByPosture(
  pii: EmbeddingPiiPosture,
  text: string
): string {
  switch (pii.posture) {
    case 'mask-identifiers':
      return maskForEmbedding(text);
    case 'attested':
      return text;
    default: {
      const unhandled: never = pii;
      void unhandled;
      return text;
    }
  }
}
