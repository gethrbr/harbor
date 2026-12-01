/**
 * The supporting material an agent attaches to a capture (the files it read,
 * the snippets it is quoting, and the atoms it leaned on) and the one place
 * that shape is read off the wire.
 *
 * Malformed evidence is rejected rather than coerced, like `domain`: a capture
 * path that quietly downgrades it to "none" makes a client bug
 * indistinguishable from an agent that had nothing to cite.
 *
 * The caps match `packages/mcp-server/src/tools/record-learning.ts`, copied
 * rather than imported because that package is a client of this route like any
 * other and a server that trusts a client's limits has no limits. They are
 * generous on purpose: evidence is supporting material, so one long path must
 * not reject the whole learning.
 */
import { AppError } from '@/middleware/error-handler';

export interface CaptureEvidence {
  files?: string[];
  snippets?: string[];
  atomIds?: string[];
  /**
   * The person's exact words, when a person stated the rule. Its presence is
   * what marks a capture person-stated rather than agent-concluded; the agent
   * passes it, never the hook ("What the row
   * carries"). It survives `captureLearning` only when the prompt hook vouched
   * for the words (`stated-by.ts`).
   */
  statedBy?: string;
  /**
   * The message a capture was saved from, for a door that has one (Slack
   * remember: `slack-remember.service.ts`). The fan-out copies it onto the
   * proposal's `sourceUrl`, which `/review` opens as "Open in Slack".
   *
   * Server-set only. `readCaptureEvidence` never reads it off a request,
   * so no client can aim that link, and `sourceUrlForCapture` honours it only
   * on a Slack remember row.
   */
  sourceUrl?: string;
}

const EVIDENCE_FILE_MAX = 1_000;
const EVIDENCE_SNIPPET_MAX = 2_000;
const EVIDENCE_ATOM_ID_MAX = 200;
const EVIDENCE_STATED_BY_MAX = 2_000;
/** Exported for `stated-by.ts`, which files unattested words as a snippet. */
export const EVIDENCE_SNIPPETS_MAX = 5;

const EVIDENCE_FIELDS = [
  { key: 'files', maxItems: 10, maxChars: EVIDENCE_FILE_MAX },
  {
    key: 'snippets',
    maxItems: EVIDENCE_SNIPPETS_MAX,
    maxChars: EVIDENCE_SNIPPET_MAX,
  },
  { key: 'atomIds', maxItems: 10, maxChars: EVIDENCE_ATOM_ID_MAX },
] as const;

/**
 * The key `evidence.statedBy` sits at: the person's line, quoted verbatim. One
 * string rather than a list, because a rule is one line and one call records
 * it.
 */
const EVIDENCE_STATED_BY_FIELD = 'statedBy';

/**
 * Read `evidence` off an untrusted request body.
 *
 * Absent stays absent. Anything present and malformed is a 400, including a
 * plain string, because no client sends one and accepting it would store a
 * shape nothing downstream can render.
 */
export function readCaptureEvidence(
  value: unknown
): CaptureEvidence | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(
      'evidence must be an object with optional files, snippets and atomIds arrays and an optional statedBy string',
      400
    );
  }

  const source = value as Record<string, unknown>;
  const evidence: CaptureEvidence = {};

  for (const { key, maxItems, maxChars } of EVIDENCE_FIELDS) {
    const raw = source[key];
    if (raw === undefined || raw === null) continue;
    if (!Array.isArray(raw)) {
      throw new AppError(`evidence.${key} must be an array of strings`, 400);
    }
    if (raw.length > maxItems) {
      throw new AppError(
        `evidence.${key} accepts at most ${maxItems} entries`,
        400
      );
    }
    const entries: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw new AppError(`evidence.${key} must be an array of strings`, 400);
      }
      // Trimmed, and empties dropped rather than rejected: an agent building
      // the array from a template can leave a blank slot, and a blank is
      // nothing to show a reviewer, not a reason to lose the other four.
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (trimmed.length > maxChars) {
        throw new AppError(
          `evidence.${key} entries are limited to ${maxChars} characters`,
          400
        );
      }
      entries.push(trimmed);
    }
    if (entries.length > 0) evidence[key] = entries;
  }

  const statedBy = source[EVIDENCE_STATED_BY_FIELD];
  if (statedBy !== undefined && statedBy !== null) {
    if (typeof statedBy !== 'string') {
      throw new AppError('evidence.statedBy must be a string', 400);
    }
    const trimmed = statedBy.trim();
    if (trimmed.length > EVIDENCE_STATED_BY_MAX) {
      throw new AppError(
        `evidence.statedBy is limited to ${EVIDENCE_STATED_BY_MAX} characters`,
        400
      );
    }
    if (trimmed) evidence.statedBy = trimmed;
  }

  // An object that carried only empty arrays is no evidence at all, and
  // storing `{}` would light up a reviewer's evidence affordance with nothing
  // behind it.
  return Object.keys(evidence).length > 0 ? evidence : undefined;
}

/**
 * Read evidence back OUT of the `Json?` column.
 *
 * **Lenient where {@link readCaptureEvidence} is strict, and the asymmetry
 * is deliberate.** That one guards the door and may reject, because a malformed
 * capture can still be fixed by its client. This one reads rows already on
 * disk, written by three code paths across a year and never constrained by the
 * column; a throw here takes down a reviewer's whole queue over one bad row
 * from the past. So anything unrecognisable reads as "no evidence".
 */
export function readStoredEvidence(value: unknown): CaptureEvidence | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const source = value as Record<string, unknown>;
  const evidence: CaptureEvidence = {};
  for (const { key } of EVIDENCE_FIELDS) {
    const raw = source[key];
    if (!Array.isArray(raw)) continue;
    const entries = raw.filter(
      (item): item is string => typeof item === 'string' && item.trim() !== ''
    );
    if (entries.length > 0) evidence[key] = entries;
  }
  const statedBy = source[EVIDENCE_STATED_BY_FIELD];
  if (typeof statedBy === 'string' && statedBy.trim() !== '') {
    evidence.statedBy = statedBy;
  }
  return Object.keys(evidence).length > 0 ? evidence : null;
}
