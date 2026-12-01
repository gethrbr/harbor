/**
 * The conflict card's merge draft - two contradicting rules → one rule that
 * replaces both, for a human to read, edit and confirm.
 *
 * This module never decides anything. Its output is a starting point in a
 * textarea; nothing it returns reaches the corpus until an owner presses
 * *Replace both with this*. That is the whole reason a model is allowed to write
 * it at all: the decidability rule puts "which of these two rules is right" in the column, and
 * proposing words a human then reads is not the same act as choosing.
 *
 * It must never dead-end the button. Every failure - model error, timeout,
 * unentitled workspace, a draft that comes back empty - returns the two bodies
 * stitched together with `fallback: true`. An owner who can make this decision
 * unaided must not be blocked by an assist that had a bad minute.
 *
 * DB-free and pure, like its neighbour `conflict-classifier.ts`, so it is
 * testable on body-pairs without a live workspace.
 */
import {
  generateStructuredObject,
  type MeterContext,
  type Provider,
  type PiiPosture,
} from '@harbor/ai';
import { z } from 'zod';

import { KG_MERGE_MODEL } from '@/lib/constants/kg-models';
import logger from '@/lib/utils/logger';

/** A merge is one call behind one click; a slow one is worse than the stitch. */
const DRAFT_TIMEOUT_MS = 30_000;

/**
 * Room for a rule as long as the ceiling allows (`MAX_LEARNING_BODY_CHARS` is
 * 8,000 ≈ 2,000 tokens) plus the JSON envelope. Too low a cap truncates the JSON
 * mid-string, which surfaces as "response did not match schema" rather than as
 * the length problem it is - the trap `ConflictVerdictSchema` documents.
 */
const DRAFT_MAX_TOKENS = 2_600;

/**
 * `.nullable()`, never `.optional()` - OpenAI's strict `response_format`
 * requires `required` to list every key in `properties` and 400s the whole
 * request otherwise. Nothing in CI can catch this: `tsc` is happy and every
 * backend test mocks `generateStructuredObject`. the same note on
 * `ConflictVerdictSchema` and `L3Schema`.
 */
const MergedRuleSchema = z.object({
  /** The merged rule, as a rule - not a description of one. */
  body: z.string(),
  /**
   * What the model had to decide to write it (e.g. "kept B's mechanism, kept A's
   * measurement caveat"). Not shown to anyone; asked for because a model that
   * must name its reconciliation writes a better `body` than one that need not.
   */
  reconciliation: z.string().nullable(),
});

interface DraftMergedRuleOptions {
  /** The rule with standing - the one the workspace has been served. */
  incumbentBody: string;
  /** The rule flagged as contradicting it. */
  challengerBody: string;
  /**
   * Who may be named in the text this call sends. Required, and with no
   * default, for the reason `LLMRequest.pii` is: an optional masking decision
   * is a forgotten one, and the forgotten answer is "send it in the clear".
   *
   * Build it with `workspacePii(workspaceId)` so person in the workspace names are
   * masked too - a bare `PIIMaskingContext` covers third-party identifiers and
   * nobody the caller did not name.
   */
  pii: PiiPosture;
  /** Meter context; omit for offline/eval calls. */
  meter?: MeterContext;
  provider?: Provider;
  model?: string;
  signal?: AbortSignal;
}

interface MergedRuleDraft {
  body: string;
  /**
   * TRUE when no model wrote this - the two rules stitched, for the owner to
   * merge by hand. The surface says so; a stitched draft presented as a
   * synthesis is the one outcome here that would waste a reviewer's trust.
   */
  fallback: boolean;
}

const RULES_NOUN = 'rules';
const SERVE_TO = 'their agents';
const VOCAB_OWNER = "the author's";

const SYSTEM_PROMPT = `You merge two ${RULES_NOUN} that have been flagged as contradicting each other into ONE rule that replaces both.

A reviewer will read what you write and then decide whether to serve it to ${SERVE_TO} in place of the two originals. Write the rule, not a report about the rules.

REQUIREMENTS:
1. Keep every operative constraint from both rules — the verbs, the thresholds, the names, the file paths, the mechanisms. If a rule says HOW something works, that mechanism survives the merge.
2. Resolve the disagreement. Where the two genuinely conflict, prefer the more SPECIFIC statement, and where they are equally specific, prefer the one that states a mechanism over the one that only states a conclusion. Never leave both sides of a contradiction standing in the merged text.
3. Where the two rules are two HALVES of one truth rather than a real conflict, state both halves in one rule — that is the most common shape here, and the merged rule should read as one claim, not as two glued together.
4. Write in ${VOCAB_OWNER} own vocabulary. Reuse their terms, their identifiers, their formatting (backticks around code, their names for their systems). Do not translate their words into more general ones.
5. NO META-COMMENTARY. Never write "this merged rule", "both rules agree", "the previous rules", "combining A and B", or any reference to the merge itself. The result must read as a rule someone wrote from scratch, because that is what it will be.
6. Be no longer than the two originals together, and shorter where they repeated each other.

Return the merged rule body, and a one-line note naming what you had to reconcile.`;

/** The stitch: both rules, whole, in the order the card shows them. */
export function stitchBodies(
  incumbentBody: string,
  challengerBody: string
): string {
  return `${incumbentBody.trim()}\n\n${challengerBody.trim()}`;
}

/**
 * Draft the merged rule. Resolves to the model's text, or to {@link stitchBodies}
 * with `fallback: true` - never rejects.
 */
export async function draftMergedRule(
  opts: DraftMergedRuleOptions
): Promise<MergedRuleDraft> {
  const { incumbentBody, challengerBody } = opts;
  const stitched = stitchBodies(incumbentBody, challengerBody);

  try {
    const { data } = await generateStructuredObject({
      provider: opts.provider ?? KG_MERGE_MODEL.provider,
      model: opts.model ?? KG_MERGE_MODEL.model,
      schema: MergedRuleSchema,
      schemaName: 'MergedRule',
      systemPrompt: SYSTEM_PROMPT,
      prompt: buildPrompt(incumbentBody, challengerBody),
      // 0, so a re-click returns the SAME draft. A merge the owner is mid-way
      // through editing must not be replaced by a different rule because a
      // request was retried.
      temperature: 0,
      maxTokens: DRAFT_MAX_TOKENS,
      signal: opts.signal ?? AbortSignal.timeout(DRAFT_TIMEOUT_MS),
      meter: opts.meter,
      // Two rule bodies in, one merged body out - and the output is what an
      // owner edits and stores. `generateStructuredObject` unmasks before it
      // returns, so the draft holds real values, never a pseudonym that would
      // outlive the request that minted it.
      pii: opts.pii,
    });

    const body = data.body.trim();
    // An empty or near-empty draft is a failure wearing a success - a reviewer
    // handed a blank box has less than they started with.
    if (body.length === 0) {
      logger.warn('[merge-drafter] model returned an empty body; stitching');
      return { body: stitched, fallback: true };
    }
    return { body, fallback: false };
  } catch (error) {
    // Logged, not thrown: the caller's contract is that the button always opens
    // an editor. the header.
    logger.warn(
      `[merge-drafter] draft failed, falling back to the stitch: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return { body: stitched, fallback: true };
  }
}

/**
 * Both rules WHOLE - deliberately unlike the classifier, which head+tail-clamps
 * at 400 chars. Clamping is safe when the question is "do these two disagree";
 * it is not safe when the answer must carry every constraint both rules state,
 * because a dropped middle is a constraint silently deleted from the corpus.
 */
function buildPrompt(incumbentBody: string, challengerBody: string): string {
  return `RULE A (the current rule, in force now):\n${incumbentBody.trim()}\n\nRULE B (flagged as contradicting it):\n${challengerBody.trim()}`;
}
