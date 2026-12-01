/**
 * The one vocabulary an LLM may use to label a piece of distilled workspace
 * knowledge, and the one place it maps onto `LearningKind`.
 *
 * This is the connector distiller's `L3_KINDS`
 * (`services/sources/distill/distill-engine.ts`), shared so the manual
 * `/knowledge` upload path and the automatic connector path cannot disagree
 * about what a "gotcha" is. The distiller imports it rather than keeping a copy.
 *
 * `DECISION` folds into `CONVENTION` on purpose: a decision is a rule once it
 * has been taken, and its rationale survives in the body ("X because Y").
 * A separate `LearningKind` for it would add a badge with no behaviour behind it.
 */
import { LearningKind } from '@prisma/client';

export const CAPTURE_KINDS = [
  'CONVENTION',
  'GOTCHA',
  'DECISION',
  'PATTERN',
  'FACT',
] as const;

type CaptureKind = (typeof CAPTURE_KINDS)[number];

/**
 * Map a capture label onto the stored `LearningKind`.
 *
 * Falls back to `CONVENTION` for an absent or unrecognized label, the same
 * fallback `convention.service` uses, so a model that omits the field still
 * produces a row rather than an error.
 *
 * ## On `FACT` to `FACT`
 *
 * On the connector path a `FACT` candidate also mints a linked
 * `Fact` row at the approval gate. The `/knowledge` upload path has no
 * such gate: it writes a draft `Convention` straight into `/context/review` for
 * a human, so the kind here is a label on the row and nothing more. There is no
 * FK from `Convention` to `Fact`, and the only reader of the kind outside
 * the connector path is `qualifyLearningTier`, which routes `FACT` to
 * Tier C (always manual). So if this path is ever wired to the auto-promoter,
 * a fact fails closed.
 */
export function learningKindForCaptureKind(
  kind: CaptureKind | undefined
): LearningKind {
  switch (kind) {
    case 'GOTCHA':
      return LearningKind.GOTCHA;
    case 'PATTERN':
      return LearningKind.PATTERN;
    case 'FACT':
      return LearningKind.FACT;
    case 'CONVENTION':
    case 'DECISION':
    default:
      return LearningKind.CONVENTION;
  }
}

/**
 * Normalize a `LearningKind` off the wire, remapping the retired `PREFERENCE`.
 *
 * `PREFERENCE` is accepted on input but never stored. Agents are long-lived and
 * many still pass `kind: "PREFERENCE"` to `harbor_record_learning`. Rejecting
 * them would lose the capture, so the value lands as a `CONVENTION`: the rule is
 * still recorded, as workspace knowledge.
 *
 * A person's own token does not get here with it: `recordLearningProxy` keeps
 * that preference in the private `personal_preferences` table first. What still
 * arrives has no private road.
 *
 * Returns `null` for anything that is not a kind at all, so the caller keeps
 * owning the 400.
 */
export const RETIRED_PERSONAL_KIND = 'PREFERENCE';

export function normalizeLearningKind(value: unknown): LearningKind | null {
  if (typeof value !== 'string') return null;
  if (value === RETIRED_PERSONAL_KIND) return LearningKind.CONVENTION;
  return (Object.values(LearningKind) as string[]).includes(value)
    ? (value as LearningKind)
    : null;
}
