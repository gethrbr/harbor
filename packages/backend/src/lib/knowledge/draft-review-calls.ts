import {
  type MeterContext,
  embedTexts,
  generateStructuredObject,
  maskIdentifiers,
  type PiiPosture,
} from '@harbor/ai';

import { KG_DRAFT_REVIEW_MODEL } from '@/lib/constants/kg-models';
import { KG_EMBEDDING_MODEL } from '@/lib/kg/embedding-model';

import {
  type DraftReviewDeps,
  DraftReviewSchema,
  withVectorCache,
} from './review-drafts';

/**
 * The model calls behind `reviewDrafts`, as production makes them, so the
 * service and the eval (`scripts/knowledge-source-eval/run.ts`) run one
 * wiring.
 */

/** `KNOWLEDGE_DRAFT_REVIEW=off` turns the review off. Read per call. */
export const draftReviewEnabled = (): boolean =>
  process.env.KNOWLEDGE_DRAFT_REVIEW !== 'off';

/** One review call's bound: up to 25 drafts, read with thinking. */
const REVIEW_TIMEOUT_MS = 90_000;
/** Room for the thinking `effort: 'high'` turns on, and 25 verdicts. */
const REVIEW_MAX_TOKENS = 8_000;

/**
 * Rule bodies' vectors, kept across extractions (per workspace and body), so a
 * site's pages and a day's re-checks embed a workspace's rules once.
 * Process-local, like the contradiction check's cache.
 */
const ruleVectors = new Map<string, number[]>();

export function draftReviewCalls(options: {
  /** Whose vectors these are: one workspace never reads another's. */
  workspaceId: string;
  meter?: MeterContext;
  pii: PiiPosture;
}): DraftReviewDeps {
  const { workspaceId, meter, pii } = options;
  return {
    review: async ({ systemPrompt, prompt }) =>
      (
        await generateStructuredObject({
          prompt,
          systemPrompt,
          schema: DraftReviewSchema,
          schemaName: 'knowledge_draft_review',
          ...KG_DRAFT_REVIEW_MODEL,
          // Native structured output with thinking: without `effort` a Claude
          // 5 model answers through a forced tool call and cannot think first
          // (`structuredProviderOptions`, packages/ai llm.ts).
          effort: 'high',
          maxTokens: REVIEW_MAX_TOKENS,
          signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
          meter: meter,
          pii,
        })
      ).data,
    embed: withVectorCache(
      (texts) =>
        embedTexts(texts, {
          model: KG_EMBEDDING_MODEL,
          meter: meter,
          pii: maskIdentifiers(),
        }),
      ruleVectors,
      `${workspaceId}\u0000`
    ),
  };
}
