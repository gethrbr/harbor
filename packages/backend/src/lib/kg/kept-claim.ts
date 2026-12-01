/**
 * A correction replaces only what it corrects.
 *
 * Example: the rule is "Deploy the payments API with the Jenkins job
 * deploy-payments, never from a laptop", and the person says "we deploy with
 * release.yml now, never the Jenkins job". Replacing the whole rule would drop
 * "never from a laptop", which nobody contradicted.
 *
 * This reads the old rule against the correction and returns what the
 * correction leaves standing, as its own rule in the old rule's words, or null
 * when the correction covers all of it. The caller mints it beside the new
 * rule, so nothing a person did not take back leaves the workspace's memory.
 *
 * What comes back is classified against the correction with the same
 * `classifyConflictPair` the capture gate uses; a kept claim the classifier
 * calls CONTRADICTS is dropped, because resurrecting the part the person took
 * back is the failure that matters.
 *
 * It uses the same model as `KG_MERGE_MODEL`: one call per replacement, which
 * is a person's correction and rare, and a cheap model's failure is a dropped
 * or resurrected constraint nobody sees.
 *
 * Never throws: the correction has already replaced the rule when this runs,
 * and a failure here only costs the kept claim.
 */
import {
  generateStructuredObject,
  type MeterContext,
  type PiiPosture,
} from '@harbor/ai';
import { z } from 'zod';

import { KG_MERGE_MODEL } from '@/lib/constants/kg-models';
import {
  classifyConflictPair,
  ESCALATION_MODEL,
} from '@/lib/kg/conflict-classifier';
import logger from '@/lib/utils/logger';

const KEPT_TIMEOUT_MS = 20_000;
const KEPT_MAX_TOKENS = 600;
/** Shorter than this is a fragment, not a rule anyone could act on alone. */
const MIN_KEPT_CHARS = 12;

const KeptClaimSchema = z.object({
  /** The part of the old rule the correction leaves standing, or null. */
  kept: z.string().nullable(),
});

const OLD_RULE_NAME = 'A saved rule';
const RULE_READER = 'an agent';

const EXAMPLE_SERVICE = 'orders';
const SYSTEM_PROMPT = `${OLD_RULE_NAME} is being replaced by a correction a person said out loud. Your job is to save the part of the OLD rule that the correction does not touch.

Return, as "kept":
- the claims of the OLD rule that the correction neither reverses nor restates, written as ONE self-contained rule ${RULE_READER} could follow on its own, reusing the OLD rule's own words, names and identifiers;
- or null when the correction covers the whole OLD rule, or the OLD rule makes only one claim.

RULES:
1. Never include anything the correction reverses, replaces or makes obsolete.
2. Never include anything the correction already says.
3. Never add a word of meaning that is not in the OLD rule. No commentary, no reference to the correction or to "the old rule".
4. A claim that only makes sense as part of what was replaced (its reason, its example, its exception) goes with it.

EXAMPLES:
- OLD "Deploy the ${EXAMPLE_SERVICE} API with the Jenkins job deploy-${EXAMPLE_SERVICE}, never from a laptop." CORRECTION "We deploy ${EXAMPLE_SERVICE} with the release.yml GitHub Action now, never the Jenkins job." → kept "Never deploy the ${EXAMPLE_SERVICE} API from a laptop."
- OLD "Use pnpm for installs." CORRECTION "We use npm, not pnpm." → kept null
- OLD "Migrations run in the release pipeline, and every migration needs a down step." CORRECTION "Migrations must never run in the release pipeline; run them by hand before the deploy." → kept "Every migration needs a down step."`;

interface KeptClaimOptions {
  /** The rule the correction replaced, as it was served. */
  oldRule: string;
  /** The person's correction, the rule now served in its place. */
  correction: string;
  /**
   * WHO may be named in the text this call sends. Required, for the reason
   * `LLMRequest.pii` is: build it with `workspacePii(workspaceId)`.
   */
  pii: PiiPosture;
  meter?: MeterContext;
  signal?: AbortSignal;
}

function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** What the correction leaves standing of the old rule, or null. */
export async function keptClaimAfterCorrection(
  opts: KeptClaimOptions
): Promise<string | null> {
  const oldRule = opts.oldRule.trim();
  const correction = opts.correction.trim();
  if (oldRule === '' || correction === '') return null;

  try {
    const { data } = await generateStructuredObject({
      provider: KG_MERGE_MODEL.provider,
      model: KG_MERGE_MODEL.model,
      schema: KeptClaimSchema,
      schemaName: 'KeptClaim',
      systemPrompt: SYSTEM_PROMPT,
      prompt: `OLD rule: ${oldRule}\n\nCORRECTION: ${correction}`,
      temperature: 0,
      maxTokens: KEPT_MAX_TOKENS,
      signal: opts.signal ?? AbortSignal.timeout(KEPT_TIMEOUT_MS),
      meter: opts.meter,
      pii: opts.pii,
    });

    const kept = data.kept?.trim() ?? '';
    if (kept.length < MIN_KEPT_CHARS) return null;
    // The whole old rule back is the model declining the task, not a remainder:
    // keeping it would re-serve exactly what the person replaced.
    if (
      normalise(kept) === normalise(oldRule) ||
      kept.length >= oldRule.length
    ) {
      logger.warn(
        '[kept-claim] model returned the whole old rule; keeping nothing'
      );
      return null;
    }

    const verdict = await classifyConflictPair(correction, kept, {
      pii: opts.pii,
      meter: opts.meter,
      escalate: ESCALATION_MODEL,
      // The first reader's doubt is enough to drop a kept claim: resurrecting
      // what the person took back is the failure this check exists for.
      confirm: false,
    });
    if (verdict.label === 'CONTRADICTS' || verdict.label === 'DUPLICATE') {
      logger.info('[kept-claim] dropped a kept claim the correction covers', {
        label: verdict.label,
      });
      return null;
    }
    return kept;
  } catch (error) {
    logger.warn(
      '[kept-claim] no kept claim; the correction replaced the whole rule',
      {
        error: error instanceof Error ? error.message : String(error),
      }
    );
    return null;
  }
}
