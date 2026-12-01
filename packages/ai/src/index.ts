/**
 * @harbor/ai
 *
 * Model providers, completions and structured output, embeddings, the meter
 * and spend-gate seams, and the masking every call to a provider goes through.
 */

// Model constants
export {
  GPT_4O,
  GPT_4_1_MINI,
  GPT_4O_MINI,
  CLAUDE_SONNET_5,
  CLAUDE_HAIKU_5_5,
  CLAUDE_HAIKU_4_5,
} from "./lib/constants/ai-models.js";

// Providers
export {
  getModel,
  getModelByName,
  isProviderAvailable,
  resolveModelSelection,
  type Provider,
} from "./lib/provider-registry.js";

// Embeddings
export {
  embedTexts,
  embedText,
  cosineSimilarity,
  type EmbedOptions,
} from "./lib/embeddings.js";

// The meter context a call names, and the spend gate, which lets every call run.
export {
  type MeterFeature,
  type MeterContext,
  checkSpendGate,
  isSpendGateRefusal,
  type SpendGateCall,
} from "./lib/meter-hooks.js";

// Completions
export {
  generateCompletion,
  generateStructuredObject,
  type LLMRequest,
  type LLMResponse,
  type StructuredObjectRequest,
} from "./lib/llm.js";

// Prompt-injection escaping for tool results placed in a prompt
export { sanitizeToolResult } from "./lib/security.js";

export type { TokenUsage } from "./types/index.js";

// Masking of people in text sent to a provider. Credential redaction is the
// `@harbor/ai/secret-patterns` subpath, which keeps the AI SDKs off the
// logger's hot path.
export { PIIMaskingContext } from "./lib/pii-masking.js";

// The required egress decision (`LLMRequest.pii` / `EmbedOptions.pii`). Every
// call into a provider declares one; there is no default, so a new entry point
// does not compile until someone chooses. `lib/pii-posture.ts`.
export {
  attestNoThirdPartyText,
  maskIdentifiers,
  maskWith,
} from "./lib/pii-posture.js";
export type {
  EmbeddingPiiPosture,
  PiiAttestation,
  PiiPosture,
} from "./lib/pii-posture.js";
