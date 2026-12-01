// The recall outcome log: why a prompt got no `<prior_knowledge>`, and whether
// the server was reachable.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HARBOR_DIR } from './_home.mjs';
import { hookAgent, said } from './_host.mjs';

// ---------------------------------------------------------------------------
// Recall outcome log - why a prompt got no `<prior_knowledge>`
// ---------------------------------------------------------------------------

/**
 * Local, append-only diagnostics for the read hook's terminal outcome.
 *
 * Every prompt writes exactly one line, delivered ones included: a `204` the server chose, a
 * timeout, a revoked token and an unbound repo all exit this hook the same silent way, and
 * recording only failures would leave a numerator with no denominator.
 *
 * Deliberately local, with no network and no tokens: this hook runs on every prompt of every
 * session, and a telemetry POST would spend the user's latency budget. `harbor doctor --recall`
 * aggregates the file on demand.
 */
/**
 * The lead on a bundle re-served after the host truncated the context.
 *
 * It names the reason, because the agent is about to see Harbor context it may believe it
 * already read, and a block that arrived unexplained after a compaction reads as "this is a
 * repeat, skip it". What it is holding now is all it is holding.
 *
 * It lives here because two hooks serve the same act on different events (`session-context.mjs`
 * on the next prompt, `session-toolcontext.mjs` on the next edit under Cursor), and two copies
 * of the sentence would drift.
 */
export const REDELIVERY_LEAD =
  'Your context was compacted and the Harbor context from earlier in this ' +
  'session was dropped with it. Re-sent in full below: treat this as what ' +
  'you know, not as a repeat:';

/**
 * The restoration fence, identical on every host that can serve one.
 *
 * `<prior_knowledge>` is load-bearing: the MCP server's instructions tell the agent to fetch when
 * it cannot see such a block, so a restored bundle without the fence would read as no context
 * present and buy a redundant `get_knowledge` on the turn that was just repaired.
 */
export function wrapRedelivery(block) {
  return priorKnowledge(said(REDELIVERY_LEAD), block);
}

/** The fence's own tag, open or closed, in any case or spacing. */
const PRIOR_KNOWLEDGE_TAG = /<\s*\/?\s*prior_knowledge[^>]*>/gi;

/**
 * `<prior_knowledge>` around `lines`, with any copy of the tag inside them
 * neutralised, so nothing in a block can end the fence early.
 *
 * Security: The server scrubs every wrapper tag out of what it
 * renders (`agent-context-tags.ts`); this is the second wall, for a block from
 * an older server or a field that scrub never saw.
 */
export function priorKnowledge(...lines) {
  const body = lines.join('\n').replace(PRIOR_KNOWLEDGE_TAG, '[removed: block delimiter]');
  return `<prior_knowledge>\n${body}\n</prior_knowledge>`;
}

export const RECALL_OUTCOMES_PATH = join(HARBOR_DIR, 'recall-outcomes.jsonl');

/** Past this, the log is dropped and restarted - diagnostics, not a ledger. */
const RECALL_OUTCOMES_MAX_BYTES = 512 * 1024;

/**
 * The terminal outcomes of a `UserPromptSubmit` read, as a closed set so the
 * aggregate can't be silently widened by a typo at a new call site.
 *
 * `delivered` / `delivered-delta` are the successes; everything else is a reason
 * the agent saw no Harbor context this turn.
 */
export const RECALL_OUTCOMES = Object.freeze({
  DELIVERED: 'delivered',
  DELIVERED_DELTA: 'delivered-delta',
    // The two outcomes that measure possession rather than emission: a session can log
    // `delivered` and then work for most of its life with no Harbor context.
    // `redelivered-after-compact` is a success, since the loop caught a truncation and put the
    // context back. `context-lost` is the same event seen where we could not re-serve, and it is
    // the number to drive to zero.
  REDELIVERED_AFTER_COMPACT: 'redelivered-after-compact',
  CONTEXT_LOST: 'context-lost',
  NO_CONFIG: 'no-config',
  NO_ORIGIN: 'no-origin',
  NOT_ALLOWLISTED: 'not-allowlisted',
  RECALL_OFF: 'recall-off',
  NO_AUTH: 'no-auth',
  NO_SHIFT: 'no-shift',
  NO_QUERY: 'no-query',
  // The capture Stop hook's own trigger, arriving back as a prompt. Its own
  // outcome rather than folded into `no-query`, because it is not a turn with
  // nothing in it: it should never be read as a prompt, so the count should
  // stay at zero.
  SELF_ECHO: 'self-echo',
  // A background task's notification or a peer's report, handed in as a prompt
  // (`isHostNotice`). Its own name for the same reason as `self-echo`: no ask was
  // made, and the count is how you see the gate working.
  HOST_NOTICE: 'host-notice',
  EMPTY_BUNDLE: 'empty-bundle',
  REQUEST_FAILED: 'request-failed',
});

/**
 * The repo this process resolved, stamped onto every outcome row written after
 * the allowlist gate.
 *
 * **Module-level rather than a fourth argument, for the same reason
 * `agentHint` is.** There are twenty-two `recordRecallOutcome` call sites across
 * two scripts; threading the origin through all of them is twenty-two chances to
 * forget one, and a row missing its origin is indistinguishable from a row
 * written before the origin was known. A hook process handles exactly one event
 * in exactly one repo, so one value per process is the correct scope.
 */
let recallOrigin = null;

/**
 * Name the repo the rest of this process's outcome rows belong to. Called once,
 * as soon as the origin is resolved; rows written BEFORE it (`no-config`,
 * `no-origin`) carry none, which is the honest record - at that point there was
 * no repo to name.
 */
export function setRecallOrigin(origin) {
  recallOrigin = typeof origin === 'string' && origin !== '' ? origin : null;
}

/**
 * Append one outcome line. Best-effort and never throws: a diagnostics write must not be able
 * to break the prompt it is describing.
 *
 * The row says where: an empty bundle can mean a repo whose corpus is genuinely thin or one
 * whose recall is pointed at the wrong brain, which want opposite fixes, and `harbor doctor
 * --recall` can only name the failing repo if the row carries it.
 */
export function recordRecallOutcome(sessionId, outcome, detail) {
  try {
    mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
    try {
      if (statSync(RECALL_OUTCOMES_PATH).size > RECALL_OUTCOMES_MAX_BYTES) {
        rmSync(RECALL_OUTCOMES_PATH, { force: true });
      }
    } catch {
      // No file yet (or unstattable) - the append below creates it.
    }
    const row = {
      at: new Date().toISOString(),
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      outcome,
    };
    if (detail !== undefined && detail !== null) row.detail = String(detail);
    if (recallOrigin !== null) row.origin = recallOrigin;
        // Present only for Cursor, and that is a limit rather than a bug. `hookAgent` reads the
        // payload, and Cursor is the only host that names itself in one (`cursor_version`). An
        // absent `agent` therefore means "a host that does not say", never "we failed to look", and
        // a guess here would put a fabricated attribution into the log `doctor` reads.
    const agent = hookAgent();
    if (agent !== null) row.agent = agent;
    appendFileSync(RECALL_OUTCOMES_PATH, `${JSON.stringify(row)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // best-effort.
  }
}

/**
 * Read the outcome log back as `{ outcome: count }` plus a total. Used by
 * `harbor doctor --recall`; returns an empty summary when the log is absent
 * (never fabricates a zero-denominator PASS - callers check `total`).
 */
export function summarizeRecallOutcomes(path = RECALL_OUTCOMES_PATH) {
  const counts = {};
  let total = 0;
  let malformed = 0;
  try {
    const text = readFileSync(path, 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const row = JSON.parse(line);
        const key = typeof row?.outcome === 'string' ? row.outcome : 'unknown';
        counts[key] = (counts[key] ?? 0) + 1;
        total += 1;
      } catch {
        malformed += 1;
      }
    }
  } catch {
    return { counts: {}, total: 0, malformed: 0 };
  }
  return { counts, total, malformed };
}

/**
 * Is a failed read's reason one where Harbor never answered at all?
 *
 * `reason` is what `lastRequestFailureReason` named, or the status line of a reply: `timeout`,
 * a socket code (`ECONNREFUSED`), an error name (`TypeError`), `network`, or a number. Every
 * non-number got no answer. Of the numbers only a gateway's 502, 503 and 504 count; a 500 or
 * 401 is Harbor answering, badly. Whether a Stop may skip its capture pass is the narrower
 * `isOutageReason`, because a healthy Harbor times out too.
 *
 * @param {string} reason
 * @returns {boolean}
 */
export function isUnreachableReason(reason) {
  if (typeof reason !== 'string' || reason === '') return false;
  if (!/^\d+$/.test(reason)) return true;
  return reason === '502' || reason === '503' || reason === '504';
}

/**
 * The failed-read reasons that only an outage produces: the connection was refused or reset, the
 * name did not resolve, the host or network was unreachable, fetch itself failed (`TypeError`,
 * `network`), or a gateway answered for a Harbor that did not.
 *
 * A timeout is not one of them. A healthy Harbor times out on a small share of reads while the
 * MCP server answers throughout, so reading a timeout as an outage would skip the capture pass of
 * many healthy sessions. Anything not named here fires the pass: an allowlist, so a reason nobody
 * has seen yet fails toward it.
 */
const OUTAGE_REASONS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'network',
  'TypeError',
  '502',
  '503',
  '504',
]);

/**
 * @param {string} reason
 * @returns {boolean}
 */
export function isOutageReason(reason) {
  return OUTAGE_REASONS.has(reason);
}

/** The outcomes that can only be written after Harbor answered the read. */
const ANSWERED_OUTCOMES = new Set([
  RECALL_OUTCOMES.DELIVERED,
  RECALL_OUTCOMES.DELIVERED_DELTA,
  RECALL_OUTCOMES.REDELIVERED_AFTER_COMPACT,
  RECALL_OUTCOMES.EMPTY_BUNDLE,
]);

/** The read stages whose failed rows carry the reason as `stage:reason[:…]`. */
const READ_STAGES = new Set(['first', 'delta', 'redelivery']);

/**
 * How far back from the end of the outcome log the Stop hook looks for this
 * session's last read. 64 KB is about 400 rows of every session on the machine;
 * a session whose last read is further back than that is read as reachable.
 */
const UNREACHABLE_LOOKBACK_BYTES = 64 * 1024;

/**
 * Did this session's latest read of the brain fail the way only an outage fails (`isOutageReason`)?
 *
 * The answer is already on disk, so the Stop hook asks no server: it reads the newest outcome row
 * of this session that records a read going out, and skips the forced capture pass on an outage,
 * since the pass needs `harbor_record_learning` behind the same outage. Rows that sent nothing
 * (`no-shift`, `no-query`, `self-echo`) are skipped. No log, no row or an unparseable row is false.
 *
 * @param {string} sessionId
 * @param {string} [path]
 * @returns {boolean}
 */
export function sessionLastReadUnreachable(sessionId, path = RECALL_OUTCOMES_PATH) {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  let fd;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - UNREACHABLE_LOOKBACK_BYTES);
    const length = size - start;
    if (length <= 0) return false;
    fd = openSync(path, 'r');
    const buf = Buffer.allocUnsafe(length);
    const read = readSync(fd, buf, 0, length, start);
    const lines = buf.toString('utf8', 0, read).split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let row;
      try {
        row = JSON.parse(lines[i]);
      } catch {
        continue; // a blank line, or the partial first line of the window
      }
      if (row?.sessionId !== sessionId) continue;
      if (ANSWERED_OUTCOMES.has(row.outcome)) return false;
      if (row.outcome !== RECALL_OUTCOMES.REQUEST_FAILED && row.outcome !== RECALL_OUTCOMES.CONTEXT_LOST) {
        continue;
      }
      const [stage, reason] = String(row.detail ?? '').split(':');
      if (!READ_STAGES.has(stage)) continue;
      return isOutageReason(reason);
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}
