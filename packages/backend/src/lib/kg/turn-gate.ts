// The turn gate: two cuts that decide whether a turn gets ranked recall at
// all. Pure, DB-free, and deliberately small.
//
// It is not another relevance floor. Several already exist
// (`MIN_INJECTION_COVERAGE`, `MIN_INJECTION_MATCHED_TERMS`,
// `SINGLE_TERM_RESIDUE_MAX_DF`, `KG_MIN_DISTINCTIVE_MATCHES`,
// `KG_DISTINCTIVE_MAX_DF_RATIO`) and they all ask whether an atom matches a
// query well enough. This module asks the prior question: is this turn a
// question at all? A floor cannot answer it, because a harness re-invocation
// carrying 30 tokens of tool output clears every term-count and coverage bar.
//
// It is also not a topic lexicon. A low-signal vocabulary written by reading
// known-bad turns restates them and separates perfectly no matter what is
// true. Both cuts here are structural: one keys on identifiers the agent
// harness mints, the other on a count that retrieval already records.
//
// Suppression is ranked-only. Both cuts suppress the ranked half and nothing
// else, so a standing always-on directive still reaches the model. A gate that
// silences a machine turn by silencing everything would also silence a real
// question like "handle prisma".

/**
 * Minimum recorded BM25 term count for a turn to earn ranked recall.
 *
 * Default 0, which means off. Set `KG_TURN_GATE_MIN_QUERY_TERMS=3` to enable
 * the cut. Term count cannot tell a harness turn from a short real question:
 * `defaultTokenize('how do we handle prisma')` is `['handle', 'prisma']`, only
 * 2 terms, and a cut at `< 3` would suppress it. Stopwords do the damage, so a
 * real question with two content words ("prisma migrations?", "auth flow?") is
 * common and sits in the same bucket as `git pull`.
 *
 * Also, a cut that removes denominators raises a cite rate whether or not any
 * answer improved, so a better rate alone is not a reason to enable it.
 *
 * The structural cut below (`isMachineTurn`) is not a threshold and has no
 * knob.
 */
export const MIN_QUERY_TERMS = Number(
  process.env.KG_TURN_GATE_MIN_QUERY_TERMS ?? 0
);

/**
 * Minimum of the best cosine any atom reaches for the turn, below which ranked
 * recall is suppressed as having nothing close.
 *
 * Default 0, which means off. Set `KG_TURN_GATE_MIN_MAX_COSINE=0.35` to enable
 * it. Cosine separates chatter ("ok go on", "thanks that worked") from real
 * questions better than term count does, but the cut silences the
 * exact-distinctive lexical arm using a number that arm can never influence.
 * An atom with no vector, or a rare identifier the embedding model has no
 * useful geometry for, is what that arm exists to reach, and this gate would
 * decide the turn is hopeless before the arm is consulted.
 *
 * Junk on chatter turns is cut a layer down instead, in
 * `getDistinctiveSoloCoverage` in `knowledge-graph.service.ts`, where a single
 * matched term must cover a majority of the query. What remains (for example
 * "thanks that worked", where `work` is the only answerable term) is
 * structurally identical to "handle prisma", which must recall, and on a
 * documentation corpus conversational words are rarer than topical ones, so no
 * corpus-relative threshold separates them.
 *
 * It is an absolute bar on a quantity that falls with query length, so it
 * would fire more readily on short turns. Re-measure it if the corpus or the
 * embedding model changes.
 */
export const MIN_TURN_MAX_COSINE = Number(
  process.env.KG_TURN_GATE_MIN_MAX_COSINE ?? 0
);

/** Why ranked recall was suppressed. `null` means the turn passed. */
export type TurnGateReason =
  | 'machine-turn'
  | 'self-echo'
  | 'few-terms'
  | 'no-semantic-signal';

/**
 * Is the corpus simply not about this turn?
 *
 * `scored` is the whole safety property. An embed outage and a topic miss
 * both produce an empty cosine map, and they call for opposite behaviour: on an
 * outage the turn must fall through to the exact-distinctive lexical arm (a
 * provider blip must not silence the product), and only a turn actually
 * measured against the corpus may be gated for having nothing close. It fails
 * open by construction: unmeasured means not suppressed.
 */
export function isSemanticallySilentTurn(input: {
  readonly scored: boolean;
  readonly maxCosine: number;
}): boolean {
  if (!input.scored) return false;
  if (MIN_TURN_MAX_COSINE <= 0) return false;
  return input.maxCosine < MIN_TURN_MAX_COSINE;
}

interface TurnGateVerdict {
  /** Skip ranked recall; the always-on block still renders. */
  readonly suppressRanked: boolean;
  /** Which cut fired, for the counter and the log line. */
  readonly reason: TurnGateReason | null;
}

/**
 * An opaque tool-use identifier minted by the agent harness (`toolu_01H8…`).
 * A human does not type one; it appears in a prompt only because the harness
 * re-invoked the agent with its own bookkeeping as the turn.
 *
 * Length floor 16 rather than an exact width so a format change lengthens the id
 * without silently switching the detector off.
 */
const HARNESS_TOOL_USE_ID_RE = /\btoolu_[A-Za-z0-9]{16,}\b/;

/**
 * The harness's re-invocation envelope, at the START of the turn: a background
 * task reporting back. Anchored on purpose - a human who pastes a notification
 * under a real question ("this fired, why?") has written a question, and the
 * question is what we rank.
 *
 * Tolerant of the serialisation rather than pinned to one: `<task-notification>`,
 * `[task notification]` and `Task notification:` are the same event.
 */
const HARNESS_NOTIFICATION_HEAD_RE = /^\s*[<[(]?\s*task[\s\-_]*notification\b/i;

/** A hash-ish token: long, alphanumeric, and carrying at least one digit. */
const OPAQUE_TOKEN_RE = /^(?=.*\d)[a-z0-9]{16,}$/;

/**
 * Is this turn the agent harness talking to itself rather than a person asking
 * something?
 *
 * Accepts either representation and needs only one:
 *   • `text`: the raw prompt, which is what the serve path holds;
 *   • `tokens`: the recorded `queryTokens`, which is what history holds. The
 *     raw text is never stored, so a detector that could only read `text` could
 *     never be re-run over past rows. Keeping both arms lets the cut be
 *     measured against the same corpus.
 *
 * Neither marker alone is enough: most harness turns carry a `toolu_` id, but
 * Monitor notifications have short ids.
 */
export function isMachineTurn(input: {
  readonly text?: string;
  readonly tokens?: readonly string[];
}): boolean {
  const { text, tokens } = input;

  if (text !== undefined) {
    if (HARNESS_TOOL_USE_ID_RE.test(text)) return true;
    if (HARNESS_NOTIFICATION_HEAD_RE.test(text)) return true;
  }

  if (tokens !== undefined && tokens.length > 0) {
    // `toolu_01H8…` tokenizes to `toolu` + the opaque id. Requiring the pair
    // rather than the bare word keeps a human sentence containing "toolu" from
    // matching - the word alone is not the identifier.
    const tooluAt = tokens.indexOf('toolu');
    if (tooluAt !== -1 && OPAQUE_TOKEN_RE.test(tokens[tooluAt + 1] ?? '')) {
      return true;
    }
    // The envelope head, post-tokenization. Anchored to the first two tokens for
    // the same reason the regex above is anchored to the string start.
    if (tokens[0] === 'task' && tokens[1] === 'notification') return true;
  }

  return false;
}

/**
 * Harbor's own Stop-hook trigger, as the start of a turn.
 *
 * `CAPTURE_TRIGGER` (`packages/cli/src/hooks/_shared.mjs`) is emitted as the
 * block reason of the capture Stop hook. Claude Code puts that reason into the
 * transcript as a `role: "user"` turn, `UserPromptSubmit` fires on it like any
 * other prompt, and the CLI recalls against it. So Harbor would ask itself a
 * question it wrote, and the answer is always empty, because no atom is about
 * its own instruction text.
 *
 * A separate reason from `machine-turn`, on purpose. Both are the machine
 * talking to itself, but only this one is Harbor's own text, which means only
 * this one has a fix at the source. `packages/cli` skips the recall outright,
 * so this counter reads zero while the CLI side holds. Folded into
 * `machine-turn` the two would be unseparable.
 *
 * Anchored at the start, exactly like {@link HARNESS_NOTIFICATION_HEAD_RE} and
 * for the same reason: a person who pastes the trigger under a real question
 * ("this fired and found nothing, why?") has written a question, and the
 * question is what we rank.
 *
 * Both arms, for the reason {@link isMachineTurn} states: the raw prompt is
 * never persisted, so a detector that could only read `text` could never be
 * re-run over past rows.
 */
export function isHarborEchoTurn(input: {
  readonly text?: string;
  readonly tokens?: readonly string[];
}): boolean {
  const { text, tokens } = input;

  if (text !== undefined && CAPTURE_TRIGGER_HEAD_RE.test(text)) return true;

  // The trigger opens "Harbor capture pass:". The spelling without the name
  // is also accepted, for older rows.
  const at = tokens?.[0] === 'harbor' ? 1 : 0;
  if (
    tokens !== undefined &&
    tokens.length >= at + CAPTURE_TRIGGER_HEAD.length
  ) {
    if (CAPTURE_TRIGGER_HEAD.every((word, i) => tokens[at + i] === word))
      return true;
  }

  return false;
}

/**
 * The trigger's opening clause, which is also the CLI's own
 * `CAPTURE_TRIGGER_SENTINEL`. The rest of the sentence can be reworded, so the
 * detector keys on the part that names the tool and cannot change without
 * changing what the hook asks for. An optional leading "Harbor " is accepted,
 * to match the CLI's sentinel.
 */
const CAPTURE_TRIGGER_HEAD_RE =
  /^\s*(?:harbor\s+)?capture pass:?\s*call\s+harbor_record_learning\b/i;

/**
 * The same clause after tokenization, in order. `harbor_record_learning` splits
 * on the underscores, which is why this is six words and not four.
 *
 * Pinned against the CLI's `CAPTURE_TRIGGER` by a parity test in
 * `turn-gate.test.ts`, which reads the CLI source. A reword that moves this
 * clause must turn that test red rather than quietly switch the detector off.
 */
const CAPTURE_TRIGGER_HEAD = [
  'capture',
  'pass',
  'call',
  'harbor',
  'record',
  'learning',
] as const;

/**
 * Decide whether this turn earns ranked recall.
 *
 * @param text raw prompt / query hint, when the caller has it
 * @param tokens the BM25 terms retrieval will actually rank on: the same array
 *   persisted as `session_retrieval_logs.queryTokens`, so the live cut and
 *   the measured cut count the same thing. A second tokenizer here would make
 *   the gate fire on a population the measurement never saw.
 * @param hasQuery did the caller supply a query at all? `false` exempts the
 *   turn from the term floor. The hint-less path falls back to recent atoms'
 *   tags, which is a substitute for a query rather than a short one; gating it
 *   on term count would silence a path that never had terms to count.
 */
export function assessTurnGate(input: {
  readonly text?: string;
  readonly tokens: readonly string[];
  readonly hasQuery: boolean;
}): TurnGateVerdict {
  const { text, tokens, hasQuery } = input;

  // Order matters only for the reason label: a machine turn is usually long, so
  // it would not trip the term floor anyway.
  if (isMachineTurn({ text, tokens })) {
    return { suppressRanked: true, reason: 'machine-turn' };
  }

  // Our own Stop-hook trigger coming back as a prompt. Checked beside the
  // harness cut rather than inside it so the two can be counted apart.
  if (isHarborEchoTurn({ text, tokens })) {
    return { suppressRanked: true, reason: 'self-echo' };
  }

  if (hasQuery && MIN_QUERY_TERMS > 0 && tokens.length < MIN_QUERY_TERMS) {
    return { suppressRanked: true, reason: 'few-terms' };
  }

  return { suppressRanked: false, reason: null };
}
