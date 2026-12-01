/**
 * Model choices for the background KG paths (distill, extraction, conflict).
 *
 * ## Why a `{provider, model}` pair and not two constants
 *
 * `generateStructuredObject` takes `provider` and `model` as two independent
 * fields. A mismatched pair, such as `provider: 'openai', model: 'claude-sonnet-5'`,
 * is a broken request. `getModelByName` rejects it locally, naming both halves,
 * but keeping the two values together here stops it arising at all.
 *
 * A retired model id fails silently on the escalation path, which only runs on
 * low-confidence calls, so keep these ids current.
 *
 * ## Why OpenAI
 *
 * Most of these paths run on OpenAI models for price and for prompt caching.
 * Anthropic's minimum cacheable prefix on Haiku is 4,096 tokens, longer than
 * every prompt sent on these paths, so nothing would be cached. OpenAI's floor
 * is 1,024, which `TRANSCRIPT_L3_SYSTEM` and `GOOGLE_DRIVE_L3_SYSTEM` clear.
 *
 * ## A model swap is a security change
 *
 * Injection resistance can fall sharply with a cheaper default, and the live
 * battery is not in CI, so nothing else would catch it. Distill reads untrusted
 * third-party text (PR bodies, Slack threads, meeting transcripts, Drive docs
 * from outside contributors), so it is the highest-value injection target in
 * the product. Any edit here needs a green `npm run sec:injection` and a
 * `npm run eval:connectors` run that does not regress.
 *
 * ## OpenAI strict structured outputs reject `.optional()`
 *
 * Every schema sent through these choices must use `.nullable()`, not
 * `.optional()`, for a field the model may omit. OpenAI's `response_format`
 * requires `required` to list every key in `properties`; an optional field is a
 * hard 400 (`Invalid schema for response_format … Missing 'memoryType'`).
 * Nothing in CI can see this: `tsc` accepts it and every backend test mocks
 * `generateStructuredObject`, so it surfaces only on a real call. See the
 * `.nullable()` comments on `L3Schema` and `ConflictVerdictSchema`.
 */
import type { Provider } from '@harbor/ai';
import {
  CLAUDE_HAIKU_5_5,
  GPT_4O,
  GPT_4O_MINI,
  GPT_4_1_MINI,
} from '@harbor/ai';

/** A provider and the model id that is valid on it, as one indivisible value. */
export interface ModelChoice {
  provider: Provider;
  model: string;
}

/**
 * Fail loudly at import if a choice lost its model id.
 *
 * Backend jest resolves `@harbor/ai` to a hand-written mock, and a
 * test that supplies its own inline `jest.mock` factory silently yields
 * `undefined` for any constant it forgot to list. Without this, that `undefined`
 * flows into the call as `model: undefined`, which `getRequestModel` quietly
 * reads as "use the provider default" - a different model than the one this
 * file names, chosen by an omission nobody wrote down.
 */
export function choice(provider: Provider, model: string): ModelChoice {
  if (!model) {
    throw new Error(
      `kg-models: model id for provider "${provider}" resolved to "${model}". ` +
        'A test mocking @harbor/ai is probably missing the constant.'
    );
  }
  return { provider, model };
}

/** L2 has-signal gate + L3 extractor in `distill-engine.ts`. */
export const KG_DISTILL_MODEL = choice('openai', GPT_4O_MINI);

/**
 * L3 for the agent-rules arm only: a repo's `CLAUDE.md` / `AGENTS.md` read into
 * rules, by `harbor init`'s import and by the GitHub and GitLab rules arms.
 *
 * gpt-4o, for `KG_MERGE_MODEL`'s reason: low volume (a rules file is read once
 * per path, and again only when a push changes it) and what it writes becomes a
 * rule served for months. The mini files process advice such as
 * "Ruthlessly iterate on these lessons until mistake rate drops." as a rule of
 * its own (`npm run test:rules-distill:live`).
 */
export const KG_RULES_DISTILL_MODEL = choice('openai', GPT_4O);

/**
 * The review a document's drafts get before Review
 * (`lib/knowledge/review-drafts.ts`): keep, or drop as a heading, an example, a
 * fragment, a slogan or a repeat. Claude Haiku 5.5 at effort high, a label over
 * a few short definitions; one call per 25 drafts.
 */
export const KG_DRAFT_REVIEW_MODEL = choice('anthropic', CLAUDE_HAIKU_5_5);

/** `/knowledge` source extraction in `knowledge-source.service.ts`. */
export const KG_EXTRACTION_MODEL = choice('openai', GPT_4O_MINI);

/**
 * One label per atom (`lib/kg/help-kind.ts`), twenty rules a call, run once
 * per atom by the labelling sweep. A classification
 * over eight short definitions, so the cheap tier.
 */
export const KG_HELP_KIND_MODEL = choice('openai', GPT_4O_MINI);

/**
 * One card per rule (`lib/kg/rule-card.ts`), twenty rules a call, run once per
 * rule text by the card sweep. It writes
 * the line the reader judges a rule by, and it reads connector rules people
 * outside the workspace wrote, so the reader's model, not the cheap tier.
 */
export const KG_RULE_CARD_MODEL = choice('openai', GPT_4_1_MINI);

/**
 * Which agent action a rule governs (`lib/kg/action-guard-label.ts`), eight
 * rules a call, once per rule text by the action-guard sweep. Claude Haiku 5.5:
 * a label over a few short definitions, at about $0.0002 a rule.
 */
export const KG_ACTION_GUARD_MODEL = choice('anthropic', CLAUDE_HAIKU_5_5);

/**
 * Which of an action's rules apply to the exact call an agent is
 * about to make (`lib/kg/action-fit.ts`), on the serving path, two short
 * looks. About $0.0003 a call.
 */
export const KG_ACTION_FIT_MODEL = choice('anthropic', CLAUDE_HAIKU_5_5);

/** Defeasible-NLI conflict classifier - the highest-volume KG path. */
export const KG_CONFLICT_MODEL = choice('openai', GPT_4O_MINI);

/**
 * Reads one reply a person typed to their agent, with the agent's answer, and
 * writes the standing rule in it if there is one. One short call per reply that
 * passes the pre-filter, so the cheap tier. The `KG_CORRECTION_MODEL` env
 * overrides it.
 */
export const KG_CORRECTION_MODEL = choice('anthropic', CLAUDE_HAIKU_5_5);

/**
 * Confidence-gated escalation tier for the conflict classifier.
 *
 * gpt-4o, the same provider as the base call, so a provider and model id can
 * never be mismatched across the escalation. It is also cheaper than Sonnet 5.
 *
 * Escalation rarely fires: contradiction calls almost never fall below the 0.6
 * confidence gate, so this constant matters for correctness more than spend.
 */
export const KG_CONFLICT_ESCALATION = choice('openai', GPT_4O);

/**
 * The conflict card's merge draft - two rules → one, for a human to edit.
 *
 * gpt-4o rather than the mini most choices here use, because volume is low:
 * one call per owner click on a small queue, not the high-volume
 * classification path. What it writes becomes a rule served for
 * months, and a cheaper model's failure mode is a dropped constraint nobody
 * notices is missing.
 */
export const KG_MERGE_MODEL = choice('openai', GPT_4O);

/**
 * "Enforce this": one rule → the command matcher a guardrail carries.
 *
 * gpt-4o for the merge draft's reason: one call per curator click, and what it
 * writes is a predicate that can refuse commands in everyone's session
 * once armed. A cheaper model's failure here is a matcher that looks right and
 * catches the wrong thing.
 */
export const GUARDRAIL_DRAFT_MODEL = choice('openai', GPT_4O);

/**
 * Cross-encoder rerank of the recall candidate set.
 *
 * gpt-4.1-mini. This is the only model call in the per-turn serving path.
 * Everything else in this file runs on a background queue where a second of
 * latency is free, so this one is picked on junk removed, latency and cost
 * together. gpt-4o-mini lets nearly every junk fact through; gpt-4.1-mini
 * removes about as much as gpt-4o at about an eighth of its cost, at a latency
 * of about a second.
 *
 * Read the injection warning at the top of this file before changing it.
 * `rerank.ts` feeds this model connector-sourced atom bodies (Slack, PR
 * descriptions, meeting transcripts) written by people outside the workspace,
 * so it is a distill-grade injection surface, not an internal-data one.
 */
export const KG_RERANK_MODEL = choice('openai', GPT_4_1_MINI);
