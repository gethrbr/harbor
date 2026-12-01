// Harbor's home on this machine, the hooks' time budgets, and the small readers
// every hook uses: stdin, JSON files and files read line by line.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const HOME = homedir();
// The loop's state dir. `HARBOR_HOME` is the test seam and the same variable
// `packages/cli/src/paths.ts` honours; the two must agree, or a test that
// redirects one passes against a directory the real hook never reads.
const HARBOR_HOME_ENV =
  process.env.HARBOR_HOME && process.env.HARBOR_HOME.trim() !== ''
    ? process.env.HARBOR_HOME
    : '';
export const HARBOR_DIR = HARBOR_HOME_ENV !== '' ? HARBOR_HOME_ENV : join(HOME, '.harbor');
/**
 * Whether Harbor's home is the person's own `~/.harbor`. A moved `HARBOR_HOME`
 * can be a directory a repo ships; `~/.harbor` is written by `harbor init`.
 */
export const HARBOR_HOME_IS_OWN = resolve(HARBOR_DIR) === resolve(HOME, '.harbor');
export const CLI_SESSIONS_DIR = join(HARBOR_DIR, 'cli-sessions');
// The Stop-hook capture net (session-capture.mjs) keeps its per-session latches
// in their OWN dir so they can never collide with the recall/report markers in
// cli-sessions/ (different lifecycle, different shape).
export const CAPTURE_DIR = join(HARBOR_DIR, 'capture');
export const SYNCED_ORIGINS_PATH = join(HARBOR_DIR, 'synced-origins.json');
/**
 * `~/.harbor/repos.json`, the checkouts this machine holds, by absolute path.
 *
 * KEEP IN SYNC with `src/repos.ts#repoRegistryFile`. Same file, same shape,
 * two writers in two processes; `parity.test.ts` pins that they agree.
 */
export const REPO_REGISTRY_PATH = join(HARBOR_DIR, 'repos.json');
/**
 * The last whole `synced-origins.json` the hooks read, kept by `readSyncedConfig`
 * itself and written by nothing else. If the live file is damaged or deleted, the
 * hooks keep running on this copy until a writer puts a whole file back. It sits in
 * Harbor's home, which the guard keeps the agent out of.
 */
export const LAST_GOOD_SYNCED_ORIGINS_PATH = join(HARBOR_DIR, 'synced-origins.last-good.json');
/**
 * When we last asked the server whether the allowlist moved. An mtime, not a
 * JSON field, because `src/state.ts#serialise` writes a closed shape and would
 * drop any key the hook added to `synced-origins.json`.
 */
export const ORIGINS_REFRESH_STAMP_PATH = join(HARBOR_DIR, 'origins-refreshed-at');
export const CLAUDE_SETTINGS_PATH = join(HOME, '.claude', 'settings.json');
/**
 * `~/.claude.json` - where the MCP entry, and therefore our bearer, actually
 * lives as of `0.1.2`. Beside `~/.claude/`, not inside it.
 *
 * Both paths are read, and the fallback is not decoration: these scripts are
 * COPIES at `~/.harbor/bin`, refreshed only by `init`. A machine can therefore
 * be running `0.1.2` hooks against a `0.1.1` layout (the entry still in
 * `settings.json`) or the reverse, in either order. Reading one file only would
 * turn a routine update into silently dead recall on whichever side lagged.
 */
export const CLAUDE_MCP_CONFIG_PATH = join(HOME, '.claude.json');
// Bare-Codex parity (M6b): the same scripts are registered as Codex hooks, and a
// Codex-only user has no ~/.claude at all. `CODEX_HOME` relocates the whole
// config dir, so honour it exactly as Codex does.
export const CODEX_CONFIG_PATH = join(
  process.env.CODEX_HOME && process.env.CODEX_HOME.trim() !== ''
    ? process.env.CODEX_HOME
    : join(HOME, '.codex'),
  'config.toml'
);

/**
 * Cursor's `~/.cursor/mcp.json`, with no environment variable override.
 *
 * Cursor has a config-dir resolver (`CURSOR_CONFIG_DIR`, `XDG_CONFIG_HOME/cursor`)
 * but uses it only for `cli-config.json`; `mcp.json` and `hooks.json` are always
 * under `~/.cursor`. Honouring `XDG_CONFIG_HOME` here would read a file Cursor
 * never writes.
 *
 * Keep in sync with `resolveCursorPaths` in `src/providers/cursor.ts`;
 * `parity.test.ts` pins the two together.
 */
export const CURSOR_MCP_PATH = join(HOME, '.cursor', 'mcp.json');

/**
 * MCP server key written into both providers' config. There is no fallback key:
 * a config without it reads as `missing` and is re-installed.
 */
export const HARBOR_MCP_KEY = 'harbor';

/**
 * True when a TOML table header names our MCP server's headers table, in
 * either of TOML's two quoting forms.
 */
export function isOurCodexHeadersTable(trimmed) {
  return (
    trimmed === `[mcp_servers.${HARBOR_MCP_KEY}.http_headers]` ||
    trimmed === `[mcp_servers."${HARBOR_MCP_KEY}".http_headers]`
  );
}

/** Per-request network timeout - the read hook runs under Claude Code's 8s cap. */
export const REQUEST_TIMEOUT_MS = 4000;

/**
 * Turn 1 waits longer than a delta. The host cap is
 * 8 s (`HOOK_CONTEXT_TIMEOUT_S`) and the drain runs concurrently, so 6.5 s
 * leaves the process room to exit. Raised from 4 s only once the server's
 * `session-bundle timing` line existed to read the p95 off: served bundles
 * were p50 2.5 s / p90 3.3 s before the reader and 4.3 s / 11.6 s after it,
 * with every one past 4 s computed and then thrown away here.
 */
export const FIRST_READ_TIMEOUT_MS = 6500;

/**
 * A delta's fetch (turns 2..N), 6 s. A prompt recall with no verdict serves nothing,
 * so a delta the reader cannot finish is an empty turn, and a large bundle needs a
 * few seconds. It stays inside the host's 8 s cap with the drain running beside it,
 * and `firstReadBudget` caps it for a connection known to hang.
 */
export const DELTA_TIMEOUT_MS = 6000;

/**
 * What the server may not spend of a fetch timeout: DNS, TLS, the two
 * transfers. Prod round trips from this machine sit at 150 to 300 ms; 400
 * covers a slow one without handing the reader time it would only lose.
 */
export const DEADLINE_NETWORK_MARGIN_MS = 400;

/**
 * The `deadlineMs` a request body carries: what the server has, in ms from
 * its own clock, before this client stops listening. Server-side it bounds the
 * reader (`RERANK_MIN_BUDGET_MS` and friends); a server that does not know the
 * field ignores it rather than answering 400.
 */
export function deadlineFor(timeoutMs) {
  return Math.max(0, timeoutMs - DEADLINE_NETWORK_MARGIN_MS);
}

/**
 * What a first read gets once this machine has stalled twice running.
 *
 * A stalled connection is accepted and never answered, so only
 * `FIRST_READ_TIMEOUT_MS` ends the request, and a session whose first read faulted
 * takes the first-read path again on the next prompt (no marker is written on a
 * fault). Without a short budget a hung network costs seconds on every prompt,
 * just inside the host's 8 s hook cap. One second is enough for a network that is
 * back, and cheap for one that is not.
 */
export const STALLED_READ_TIMEOUT_MS = 1000;

/**
 * How many stalls in a row earn the short budget.
 *
 * Two, not one: a single timeout is an ordinary slow round trip, the server's
 * own served-bundle p90 was 11.6 s while the reader was being tuned, and
 * shortening the budget on one of those turns a slow bundle into no bundle.
 * Two in a row is the connection, not the read.
 */
export const STALLS_BEFORE_SHORT_BUDGET = 2;

/**
 * How long the short budget holds before one full-budget probe is allowed.
 *
 * A healthy bundle does not fit in `STALLED_READ_TIMEOUT_MS`, so without a probe a
 * machine whose network recovered would time out at 1 s, record a fresh stall, and
 * stay on the short budget forever.
 */
export const STALL_RECHECK_INTERVAL_MS = 5 * 60 * 1000;

/**
 * This machine's memory of a connection that hangs.
 * Shape: `{ apiBase, stalls, shortenedAt?, noticedAt? }`.
 */
export const RECALL_STALL_PATH = join(HARBOR_DIR, 'recall-stall.json');

/**
 * The stall record for `apiBase`, or null when this machine has none.
 *
 * Keyed on the API base: a different base reads as no record, so pointing the hooks
 * at a local backend does not inherit another network's outage.
 */
function readRecallStall(apiBase) {
  const stall = readJsonFile(RECALL_STALL_PATH);
  if (!stall || stall.apiBase !== apiBase) return null;
  if (typeof stall.stalls !== 'number' || stall.stalls <= 0) return null;
  return stall;
}

/**
 * The first read's budget on this machine, and whether it is the short one.
 *
 * The caller needs both: the number to spend, and the fact to tell the person,
 * because "no Harbor context this turn" reads as an outage when the truth is
 * that we stopped waiting.
 */
export function firstReadBudget(apiBase) {
  const stall = readRecallStall(apiBase);
  if (!stall || stall.stalls < STALLS_BEFORE_SHORT_BUDGET) {
    return { timeoutMs: FIRST_READ_TIMEOUT_MS, shortened: false, announced: false };
  }
  const shortenedAt =
    typeof stall.shortenedAt === 'number' ? stall.shortenedAt : 0;
  // The five-minute probe. A clock that went backwards reads as "due", which
  // costs one slow prompt and is the safe way to be wrong here.
  if (Date.now() - shortenedAt >= STALL_RECHECK_INTERVAL_MS) {
    return { timeoutMs: FIRST_READ_TIMEOUT_MS, shortened: false, announced: false };
  }
  return {
    timeoutMs: STALLED_READ_TIMEOUT_MS,
    shortened: true,
    announced: typeof stall.noticedAt === 'string',
  };
}

/**
 * Remember that a first read stalled against `apiBase`.
 *
 * Only a timeout belongs here: a refusal, a DNS miss or a 500 comes back fast, so a
 * shorter budget would not help. `stalls` saturates at the threshold, and
 * `shortenedAt` is re-stamped on every stall, so a failed probe falls straight back
 * to the short budget.
 */
export function noteRecallStall(apiBase, announced = false) {
  const previous = readRecallStall(apiBase);
  const stalls = Math.min(
    (previous ? previous.stalls : 0) + 1,
    STALLS_BEFORE_SHORT_BUDGET
  );
  // `noticedAt` is per machine, not per session. The "no Harbor context this turn"
  // line is gated on the session marker, and on a hanging network no marker is ever
  // written, so the longer "your connection has hung" notice must not repeat on
  // every prompt. It is said once, and the connection answering clears the record.
  const noticedAt =
    previous && typeof previous.noticedAt === 'string'
      ? previous.noticedAt
      : announced
        ? new Date().toISOString()
        : undefined;
  writeRecallStall({
    apiBase,
    stalls,
    ...(stalls >= STALLS_BEFORE_SHORT_BUDGET ? { shortenedAt: Date.now() } : {}),
    ...(noticedAt === undefined ? {} : { noticedAt }),
  });
}

/**
 * Forget it. Called whenever the connection answered at all, including with a
 * 500 or a 401: the streak this file holds is about a socket that never
 * replies, and anything that replied has ended it.
 */
export function clearRecallStall() {
  try {
    rmSync(RECALL_STALL_PATH, { force: true });
  } catch {
    // Best-effort, like everything else in this file. The worst case is one
    // more short-budget prompt.
  }
}

function writeRecallStall(stall) {
  try {
    mkdirSync(dirname(RECALL_STALL_PATH), { recursive: true });
    writeFileSync(RECALL_STALL_PATH, `${JSON.stringify(stall)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // A machine that cannot write this keeps the full first-read budget.
    // Never worth throwing out of a hook for.
  }
}
/**
 * How long an allowlist miss is trusted before the server is asked again.
 *
 * Only misses pay this; a repo already on the allowlist never makes the call. Ten
 * minutes means a repo just bound elsewhere is picked up without waiting for a
 * `harbor bind` on this machine.
 */
export const ORIGINS_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
/** Cap the drain so a pathological marker dir can never stall a prompt. */
export const MAX_DRAIN = 20;
/** Markers older than this are GC'd (well beyond any real session length). */
export const MARKER_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/**
 * How long a session must be silent before another session may close its books.
 *
 * `drainOtherSessions` has no liveness check: it treats any other session as dead,
 * which is only true with one terminal open. This threshold keeps a newer `claude`
 * from closing an older one's books mid-conversation, and it is far below
 * `MARKER_TTL_MS`, so a crashed session is still closed. A session idle past it
 * and then resumed is still drained while live.
 */
export const DRAIN_IDLE_MS = 30 * 60 * 1000;
// The drain scrapes each stale session's own transcript so its `citedOrdinals` are
// real. That is file I/O inside `UserPromptSubmit`, which runs under the host's 8 s
// cap, so it has two bounds. Past a bound the session is still drained and the
// field is omitted, which never produces a wrong datapoint.
/** Max stale transcripts scraped per drain, newest marker first. */
export const MAX_SCRAPE_PER_DRAIN = 5;
/** How much of a file `forEachLineSync` holds in memory at once. */
const LINE_READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Walk a file's lines synchronously, holding one chunk plus the current line
 * rather than the whole file. Returns `false` when the file could not be read at
 * all, the caller's `null` (no information) case.
 *
 * A `StringDecoder` is used, not `toString()` per chunk: a multi-byte character
 * straddling a chunk boundary would otherwise decode to replacement characters and
 * could corrupt a `harbor-applied:` line or an `lrn_` ref.
 *
 * The trailing fragment is delivered as a final line. A transcript being appended
 * to ends mid-record, and callers `JSON.parse` inside a try, so a torn line is skipped.
 */
// Exported for `scripts/guardrail-replay.mjs` (the replay gate). Reading a
// 2 GB corpus of transcripts a line at a time is the same job the scraper does,
// and a second implementation would be a second place to get the memory ceiling
// wrong.
export function forEachLineSync(path, onLine) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return false;
  }
  try {
    const decoder = new StringDecoder('utf8');
    const buf = Buffer.allocUnsafe(LINE_READ_CHUNK_BYTES);
    let carry = '';
    for (;;) {
      const read = readSync(fd, buf, 0, LINE_READ_CHUNK_BYTES, null);
      if (read <= 0) break;
      carry += decoder.write(buf.subarray(0, read));
      // One slice per LINE plus one per chunk. Re-slicing `carry` on every
      // newline instead is quadratic on a transcript whose lines are large
      // tool results, which is exactly what these files are made of.
      let start = 0;
      let nl = carry.indexOf('\n', start);
      while (nl !== -1) {
        onLine(carry.slice(start, nl));
        start = nl + 1;
        nl = carry.indexOf('\n', start);
      }
      if (start > 0) carry = carry.slice(start);
    }
    carry += decoder.end();
    if (carry !== '') onLine(carry);
    return true;
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Read all of stdin (the Claude Code hook input JSON). Returns '' immediately on
 * a TTY (a manual/no-input run) so the hook never hangs waiting for EOF.
 */
export async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  try {
    for await (const chunk of process.stdin) chunks.push(chunk);
  } catch {
    return '';
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Parse a JSON file, returning null on any error (missing / malformed). */
export function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}
