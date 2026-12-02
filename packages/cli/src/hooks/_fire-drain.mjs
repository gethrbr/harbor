// The fire queue's engine: what a machine saw, projected onto the wire and carried to the
// workspace. Run by `session-capture.mjs` at Stop with the hooks' own bearer, to
// `POST /context/agent/guardrails/fires`. `guardrail-drain.ts` is the CLI's typed copy.
//
// The hooks cannot import TypeScript, and a second copy of the projection is how a path
// reaches the server through one door and not the other. So the queue rules and the wire
// projection live here, and each caller brings only how to `post` a batch and how to
// `withLock` the queue (pinned by `parity.test.ts`). Imports nothing from `_shared.mjs`, so
// the CLI process loads it without the hooks' module-scope reads.
//

import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';

/** The target buckets. Same six words the hook and the backend enum use. */
export const BUCKETS = ['source', 'home', 'unknown', 'other', 'build', 'scratch'];

/** At most this many rows per request - `ingestFiresSchema` caps `fires` at 500. */
const BATCH = 500;

/**
 * The program, without the directory it may have been spelled with.
 *
 * `/usr/local/bin/rm` is a path, and it would have travelled. `resolve`
 * takes the first token as written, so an absolute spelling keeps its
 * directories. Rare - a matcher compares `program` for equality, so a slashed
 * spelling matches almost nothing - and one line to make the payload's
 * "no path leaves here" claim structural rather than probable.
 */
function wireProgram(program, via) {
  if (via === 'mcp') return wireServerName(program);
  const cut = program.lastIndexOf('/');
  return cut === -1 ? program : program.slice(cut + 1);
}

/**
 * An MCP fire's program, a tool or a server's name, with any path cut out of it.
 *
 * A server's name (`_mcp-identity.mjs`) is a host or a program and package, but a local
 * server's "package" can be a script path (`node /Users/someone/srv.js`) and a URL spec keeps
 * its path. A scoped package (`@scope/pkg`) and a word with no slash pass; a host with a path
 * keeps the host; any other path keeps its last part. Each cut leaves `…`, so the name on
 * the page approves nothing and the person approves the server by what `harbor scan` prints.
 */
export function wireServerName(program) {
  return program
    .split(' ')
    .map((token) => {
      if (!/[\\/]/.test(token) || /^@[\w.-]+\/[\w.@-]+$/.test(token)) return token;
      const host = /^([\w-]+(?:\.[\w-]+)+(?::\d+)?)\//.exec(token);
      if (host !== null) return `${host[1]}/…`;
      return `…/${token.split(/[\\/]/).pop() ?? ''}`;
    })
    .join(' ');
}

/**
 * How the command was reached, as a closed vocabulary rather than the local label.
 *
 * The local label carries an absolute path: `_resolve-command.mjs` labels a script hop
 * `npm run dev:reset (/Users/someone/repo/package.json)`, chained with ` <- ` for every hop
 * after the first. Uploading it verbatim would put a home directory on the wire through a
 * field that reads like a category, and truncating it would put half of one there.
 *
 * Over-long rows are kept rather than dropped, because script indirection is where
 * destructive commands hide. What is lost is which script, which no count is keyed on.
 */
export function wireVia(via) {
  if (via === 'direct' || via === 'file' || via === 'cycle' || via === 'mcp') return via;
  if (via === 'depth' || via === 'unresolved-script') return via;
  // The leak catch: a guarded secret in a tool's output.
  if (via === 'leak') return via;
  if (via.includes(' run ')) return 'script';
  if (via.includes(' -c')) return 'shell';
  // Anything unrecognised is reported as unrecognised rather than passed through:
  // a future label from the resolver must not be able to smuggle a path here by
  // being new.
  return 'other';
}

/**
 * One local ledger row, projected onto the wire, or `null` if it cannot be.
 *
 * There is no `argv` and no path-shaped field in what this returns: the backend has no
 * column for it, and its schema is `.strict()`.
 *
 * Rows are validated here, because a poison row would wedge the queue: a batch the API
 * answers 400 to is retried on every tick, and every later fire sits behind it.
 *
 * A row with no `sessionId` is still uploaded, with `sessionId` absent. Identity comes from
 * the fire's own `fireId`.
 */
/** The hook's lowercase modes on the Prisma enum. */
const WIRE_MODES = { observe: 'OBSERVE', hold: 'HOLD', block: 'BLOCK' };

/** The same bound the hook applies (`EXCEPTION_REASON_MAX` in `_guardrail.mjs`). */
const EXCEPTION_REASON_MAX = 200;

/** Anything unrecognised lands on OBSERVE: the direction that cannot overstate a rule. */
function wireMode(mode) {
  return WIRE_MODES[mode] ?? 'OBSERVE';
}

export function toOutgoingFire(row) {
  if (row === null || typeof row !== 'object') return null;

  const candidateKey = typeof row.candidate === 'string' ? row.candidate : '';
  const program = typeof row.program === 'string' ? row.program : '';
  const via = typeof row.via === 'string' ? row.via : '';
  const sessionId = typeof row.sessionId === 'string' ? row.sessionId : '';
  const rawFireId = typeof row.fireId === 'string' ? row.fireId : '';
  const fireId = rawFireId.length > 64 ? '' : rawFireId;
  const firedAt = typeof row.at === 'string' ? row.at : '';

  if (candidateKey === '' || candidateKey.length > 120) return null;
  if (program === '' || wireProgram(program, via).length > 80) return null;
  if (via === '') return null;
  // Only a sessionId that is present and OVERLONG is a defect worth dropping the
  // row for. An absent one is simply unattributed, and travels as `null`.
  if (sessionId.length > 120) return null;
  // `z.string().datetime()` accepts ISO-8601 with an offset; `toISOString()` is
  // what wrote it. A row whose stamp does not parse cannot be ordered or deduped.
  if (firedAt === '' || Number.isNaN(Date.parse(firedAt))) return null;

  const targetClass =
    typeof row.targetClass === 'string' && BUCKETS.includes(row.targetClass)
      ? row.targetClass
      : null;

  const rawCount = row.operandCount;
  const operandCount =
    typeof rawCount === 'number' && Number.isFinite(rawCount)
      ? Math.min(1000, Math.max(0, Math.trunc(rawCount)))
      : 0;

  return {
    candidateKey,
    program: wireProgram(program, via),
    via: wireVia(via),
    sessionId: sessionId === '' ? null : sessionId,
    // Minted by `recordFire` at fire time. A ledger row without one is sent
    // without it, and the server falls back to hashing the retired key so those
    // rows keep the idempotency they were written with.
    ...(fireId === '' ? {} : { fireId }),
    firedAt: new Date(firedAt).toISOString(),
    targetClass,
    operandCount,
    // The mode AT THE MOMENT IT FIRED, uppercased onto the Prisma enum. The
    // hook writes `block`, `hold` or `observe` and nothing else; anything
    // unrecognised lands on OBSERVE, which is the direction that cannot overstate
    // what the rule was doing to somebody.
    mode: wireMode(row.mode),
    // Only on a fire this machine's own file disarmed (`localOverrides`), so
    // the page can say a rule is switched off somewhere. Absent on every other row,
    // which keeps an ordinary batch acceptable to a backend from before the field.
    ...(WIRE_MODES[row.localMode] !== undefined ? { localMode: wireMode(row.localMode) } : {}),
    // Only on a call a person let through with `harbor allow-once`, and
    // it is the reason THEY typed for the record, bounded where the hook wrote it.
    // Absent on every other row, for the same backend-compatibility reason as above.
    ...(typeof row.exceptionReason === 'string' && row.exceptionReason.trim() !== ''
      ? { exceptionReason: row.exceptionReason.trim().slice(0, EXCEPTION_REASON_MAX) }
      : {}),
    // The agent and the machine, so a block alert can name them.
    // A fixed vocabulary and an opaque id shape, so neither field can carry anything else.
    // Absent when unknown, for the same backend-compatibility reason as above.
    ...(WIRE_AGENTS.has(row.agent) ? { agent: row.agent } : {}),
    ...(typeof row.machineKey === 'string' && MACHINE_KEY.test(row.machineKey) ? { machineKey: row.machineKey } : {}),
  };
}

/** The hosts a hook names itself as (`hostAgentName`). Anything else travels as nothing. */
const WIRE_AGENTS = new Set(['claude', 'codex', 'cursor', 'copilot']);

/** `machine.json`'s id: a UUID, held to a shape no path or name can take. */
const MACHINE_KEY = /^[0-9A-Za-z-]{1,64}$/;

/** Rows keyed by the repo they fired in. `''` means no repo could be named. */
export function groupByOrigin(lines) {
  const { groups, skipped } = groupRows(lines);
  return { batches: new Map([...groups].map(([origin, g]) => [origin, g.fires])), skipped };
}

/**
 * `groupByOrigin`, keeping each fire's own ledger line beside it, so a queue that fails
 * part-way can be written back with only the rows nobody acknowledged.
 */
function groupRows(lines) {
  const groups = new Map();
  let skipped = 0;
  for (const line of lines) {
    const text = line.trim();
    if (text === '') continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A half-written last line is normal: the hook appends while this runs.
      skipped += 1;
      continue;
    }
    const fire = toOutgoingFire(parsed);
    if (fire === null) {
      skipped += 1;
      continue;
    }
    const origin =
      parsed !== null && typeof parsed === 'object' && typeof parsed.originUrl === 'string'
        ? parsed.originUrl
        : '';
    const group = groups.get(origin);
    if (group) {
      group.fires.push(fire);
      group.lines.push(text);
    } else {
      groups.set(origin, { fires: [fire], lines: [text] });
    }
  }
  return { groups, skipped };
}

/**
 * What one answer from the server means for the queue, by HTTP status.
 *
 *   - 2xx: stored. `'sent'`.
 *   - 404: this backend has no such route. Keep everything; a client ahead of its server
 *     must not throw away its observations.
 *   - 401 / 402 / 403 / 429 / 5xx: transient or fixable. Keep and retry.
 *   - any other 4xx: the server refused this payload. Retrying never ends, so those rows
 *     are dropped and counted: `'rejected'`.
 * The same split `api.ts`'s `classify` makes, for the hook, which has no `ApiError`.
 */
export function answerForStatus(status) {
  if (status >= 200 && status < 300) return 'sent';
  if (status === 404) return { kind: 'unsupported', message: `HTTP ${status}` };
  // `refused`: this credential or this workspace was turned away, and the next Stop
  // will be too, so the queue is held a while rather than resent on every turn.
  if ([401, 402, 403].includes(status)) return { kind: 'error', message: `HTTP ${status}`, refused: true };
  if (status === 429 || status >= 500) {
    return { kind: 'error', message: `HTTP ${status}` };
  }
  return 'rejected';
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readIfExists(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * Post one file's worth of rows, one request per repo, `BATCH` rows at a time. On a
 * failure worth retrying, `left` is the ledger lines of every row not yet answered.
 */
async function sendAll(groups, post) {
  let sent = 0;
  let rejected = 0;
  const entries = [...groups];
  for (let g = 0; g < entries.length; g += 1) {
    const [origin, { fires, lines }] = entries[g];
    for (let i = 0; i < fires.length; i += BATCH) {
      const slice = fires.slice(i, i + BATCH);
      const answer = await post(origin, slice);
      if (answer === 'sent') {
        sent += slice.length;
        continue;
      }
      if (answer === 'rejected') {
        rejected += slice.length;
        continue;
      }
      // Set when the queue must be KEPT: the failure is worth retrying.
      const left = [...lines.slice(i), ...entries.slice(g + 1).flatMap(([, rest]) => rest.lines)];
      return { sent, rejected, keep: answer, left };
    }
  }
  return { sent, rejected, keep: null, left: [] };
}

/** Write a queue whole through a rename, so a crash mid-write leaves the old one. */
async function rewriteQueue(queuePath, lines) {
  const tmp = `${queuePath}.${process.pid}.tmp`;
  await writeFile(tmp, lines.map((l) => `${l}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, queuePath);
}

/** How long a queue the server refused (401/402/403) waits before it is offered again. */
export const REFUSED_HOLD_MS = 15 * 60_000;

/** Beside the queue: when the server last refused it, so the next Stops do not resend it. */
function heldPath(sendingPath) {
  return `${sendingPath}.held`;
}

/** The refusal still holding the queue back, or `null`. A note from the future holds nothing. */
async function heldBy(sendingPath, now) {
  try {
    const note = JSON.parse(await readFile(heldPath(sendingPath), 'utf8'));
    const at = Date.parse(note?.at ?? '');
    if (!Number.isFinite(at) || at > now || now - at >= REFUSED_HOLD_MS) return null;
    return typeof note.message === 'string' ? note.message : 'refused';
  } catch {
    return null;
  }
}

/**
 * Send everything in `queuePath`, and delete it only if the server took it all.
 *
 * At-least-once, deliberately, and the server is what makes that safe.
 * `fireId` plus `skipDuplicates` means a batch that was stored and then lost its
 * acknowledgement collides on the retry instead of double-counting the evidence a
 * promotion gets argued from. The alternative - deleting rows as they are sent -
 * loses them the moment the process dies mid-flush, and a lost fire is invisible
 * in a way a duplicate is not.
 */
async function drainQueue(queuePath, post) {
  const text = await readIfExists(queuePath);
  if (text.trim() === '') {
    // An empty queue file is still a file. Remove it so the next tick can rotate.
    await rm(queuePath, { force: true });
    return { kind: 'idle' };
  }

  const { groups, skipped } = groupRows(text.split('\n'));
  let queued = 0;
  for (const group of groups.values()) queued += group.fires.length;
  if (queued === 0) {
    await rm(queuePath, { force: true });
    return { kind: 'drained', sent: 0, skipped, rejected: 0 };
  }

  const result = await sendAll(groups, post);
  if (result.keep !== null) {
    const left = queued - result.sent - result.rejected;
    // Only the rows nobody answered go back. Keeping the whole file resent every
    // batch the server had already stored or refused, on every retry: `fireId` makes a
    // resent row harmless on the server, but a ledger from before `fireId` has none,
    // and a refused batch would be posted again only to be refused again.
    if (left < queued) await rewriteQueue(queuePath, result.left);
    if (result.keep.refused === true) {
      await writeFile(
        heldPath(queuePath),
        `${JSON.stringify({ at: new Date().toISOString(), message: result.keep.message })}\n`,
        { encoding: 'utf8', mode: 0o600 }
      ).catch(() => undefined);
    }
    return result.keep.kind === 'unsupported'
      ? { kind: 'unsupported', queued: left }
      : { kind: 'error', message: result.keep.message, queued: left };
  }
  await rm(queuePath, { force: true });
  return { kind: 'drained', sent: result.sent, skipped, rejected: result.rejected };
}

function merge(first, second) {
  if (first.kind === 'idle') return second;
  if (second.kind === 'idle') return first;
  if (first.kind !== 'drained') return first;
  if (second.kind !== 'drained') return second;
  return {
    kind: 'drained',
    sent: first.sent + second.sent,
    skipped: first.skipped + second.skipped,
    rejected: first.rejected + second.rejected,
  };
}

/**
 * Carry this machine's observations to the workspace; never throws. A queue left
 * by a failed drain is sent first, and the live ledger is rotated only after.
 * Returns `idle`, `drained`, `unsupported` or `error`.
 *
 * @param {{
 *   firesPath: string,
 *   sendingPath: string,
 *   post: (originUrl: string, fires: object[]) => Promise<'sent' | 'rejected' | { kind: 'unsupported' | 'error', message: string }>,
 *   withLock: (path: string, critical: () => Promise<object>) => Promise<object>,
 * }} io
 */
export async function drainFireQueue({ firesPath, sendingPath, post, withLock }) {
  try {
    // Locked, because two drains rotating at once lose a file. `rename` is
    // atomic and would silently replace an unacknowledged queue with a newer one.
    // The lock is on the queue path, so a hook appending to the LIVE ledger is
    // never blocked by it - nothing on the PreToolUse path waits on this.
    return await withLock(sendingPath, async () => {
      // A refused queue waits, it is not resent on every Stop. A dead credential
      // or a refused workspace answers every turn the same way, and each answer was
      // a request carrying the whole queue. The rows stay, the live ledger keeps its
      // own size bound (`recordFire`), and after the hold the queue is offered again.
      const held = await heldBy(sendingPath, Date.now());
      if (held !== null && (await exists(sendingPath))) {
        return { kind: 'error', message: `held after ${held}`, queued: 0 };
      }
      await rm(heldPath(sendingPath), { force: true });
      const leftover = (await exists(sendingPath))
        ? await drainQueue(sendingPath, post)
        : { kind: 'idle' };

      // Only rotate onto a path that is now free. A leftover queue that could not
      // be delivered keeps its place at the front of the line.
      if (await exists(sendingPath)) return leftover;
      if (!(await exists(firesPath))) return leftover;
      await rename(firesPath, sendingPath);
      return merge(leftover, await drainQueue(sendingPath, post));
    });
  } catch (err) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
      queued: 0,
    };
  }
}
