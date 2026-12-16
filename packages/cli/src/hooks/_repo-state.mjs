// This machine's repo registry, and the tool-context hook's state between calls.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HARBOR_DIR, REPO_REGISTRY_PATH, readJsonFile } from './_home.mjs';
import { tryLock, writeAtomicSync } from './_lock.mjs';
import { normalizeOriginUrl } from './_origin.mjs';

// ---------------------------------------------------------------------------
// Repo registry
// ---------------------------------------------------------------------------

/** True when the parsed registry files `path` under another origin that is still known. */
function filedAsOtherKnown(parsed, origin, path, knownOrigins) {
  if (!(knownOrigins instanceof Set)) return false;
  const rows = Array.isArray(parsed?.repos) ? parsed.repos : [];
  return rows.some((row) => {
    if (row === null || typeof row !== 'object' || row.path !== path || typeof row.originUrl !== 'string') return false;
    const filed = normalizeOriginUrl(row.originUrl);
    return filed !== '' && filed !== origin && knownOrigins.has(filed);
  });
}

/** True when the parsed registry already files `path` under exactly `origin`. */
function registryHasCheckout(parsed, origin, path) {
  const rows = Array.isArray(parsed?.repos) ? parsed.repos : [];
  return rows.some(
    (row) =>
      row !== null &&
      typeof row === 'object' &&
      row.path === path &&
      typeof row.originUrl === 'string' &&
      normalizeOriginUrl(row.originUrl) === origin
  );
}

/**
 * Record that this machine holds a checkout of `originUrl` at `path`.
 *
 * The backend binds an origin but every local job needs a path, so a repo bound in the web app
 * would be invisible on disk. The hook already resolved the origin and root and runs inside the
 * checkout. A checkout filed under a repo Harbor still knows is not re-filed from here, because
 * Harbor Guard judges it by this row (`guardOrigin`) and a live `git remote set-url` must not
 * move it; a rename or transfer re-files once the old origin leaves `knownOrigins`. Writes only
 * when the row is new or its origin moved, and never throws or waits (same rule as
 * `src/repos.ts#noteCheckout`). Returns whether it wrote, so the prompt hook can start the
 * daily job for a new checkout (`_daily.mjs#startDaily`).
 */
export function noteCheckout(originUrl, path, knownOrigins) {
  const origin = normalizeOriginUrl(originUrl ?? '');
  if (origin === '' || typeof path !== 'string' || path === '') return false;
  if (filedAsOtherKnown(readJsonFile(REPO_REGISTRY_PATH), origin, path, knownOrigins)) return false;
  // Outside the lock, deliberately: "already registered" is the answer on every
  // prompt but the first, and taking a cross-process lock to discover it is the
  // cost this whole function is shaped to avoid.
  if (registryHasCheckout(readJsonFile(REPO_REGISTRY_PATH), origin, path)) return false;
  const release = tryLock(REPO_REGISTRY_PATH);
  if (!release) return false;
  try {
    // Re-read inside the section. The pre-check raced by construction, and a
    // second writer between the two would otherwise be overwritten here.
    const current = readJsonFile(REPO_REGISTRY_PATH);
    if (registryHasCheckout(current, origin, path)) return false;
    if (filedAsOtherKnown(current, origin, path, knownOrigins)) return false;
    const rows = Array.isArray(current?.repos) ? current.repos : [];
    // Last write wins per PATH, `src/repos.ts#dedupe`'s rule, because two
    // checkouts of one repository (a worktree, a second clone) both deserve
    // context, so the key is the path and never the origin.
    const kept = rows.filter(
      (row) => row !== null && typeof row === 'object' && row.path !== path
    );
    const next = [...kept, { originUrl: origin, path, addedAt: new Date().toISOString() }];
    mkdirSync(dirname(REPO_REGISTRY_PATH), { recursive: true, mode: 0o700 });
    writeAtomicSync(
      REPO_REGISTRY_PATH,
      `${JSON.stringify({ version: 1, repos: next }, null, 2)}\n`
    );
    return true;
  } catch {
    // Best effort. An unwritable registry degrades to today's behaviour: the
    // daily job serves whatever `harbor bind` registered, and nothing new breaks.
    return false;
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Tool-context hook state
// ---------------------------------------------------------------------------

/** Per-session record of which keys the tool hook has already fired on. */
export function firedKeysPathFor(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_');
  return join(HARBOR_DIR, 'toolcontext', `${safe}.json`);
}

/**
 * Claim a key for this session, returning false if it was already claimed.
 *
 * Dedup is per PATH, not per call: measured over 601 sessions, 18,379 Write/Edit
 * calls touch only 6,964 distinct files (62% fewer), and re-injecting the same
 * rule on the fourth edit of one file is pure waste.
 */
export function claimFiredKey(sessionId, key) {
  const path = firedKeysPathFor(sessionId);
  const existing = readJsonFile(path);
  const keys = Array.isArray(existing?.keys) ? existing.keys : [];
  if (keys.includes(key)) return false;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Bounded: a runaway session must not grow this file without limit.
    const next = [...keys, key].slice(-200);
    writeFileSync(
      path,
      JSON.stringify({ ...(existing ?? {}), keys: next }),
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {
    // If we can't persist the claim, still fire once rather than never.
  }
  return true;
}

/**
 * How many lookups in a row may come back empty before this session pauses.
 * Three is enough to distinguish "this file happens to be unknown" from "this
 * graph has nothing for this repo".
 */
export const TOOL_MISS_BACKOFF = 3;

/**
 * How many new files a pause skips before the session asks again.
 *
 * Three empty answers stand the session down, and three empty answers is what most sessions
 * open with (a `package.json`, a config, a test file know no rule), so the pause is finite:
 * it keeps the guard's point, no blocking round-trip on every edit against a graph that knows
 * nothing, and still asks later for the file whose rule exists.
 */
export const TOOL_MISS_PAUSE = 10;

/**
 * The cold-start guard: a pause, not another gate.
 *
 * Each pull-hook lookup blocks the tool result (`PostToolUse`). On a workspace whose graph is
 * empty or knows nothing about this repo, that buys nothing and is spent on every edit. Guessing
 * in advance which files are worth asking about is unreliable, so this asks the only question a
 * client can answer honestly: has asking worked yet in this session? Three empties in a row
 * before any answer and the session skips the next `TOOL_MISS_PAUSE` new files, then asks
 * again. Once the graph has answered, the session never pauses.
 */
export function noteToolLookup(sessionId, served) {
  const path = firedKeysPathFor(sessionId);
  const existing = readJsonFile(path) ?? {};
  const answered = served || existing.answered === true;
  const misses = served ? 0 : (Number(existing.misses) || 0) + 1;
  const next =
    !answered && misses >= TOOL_MISS_BACKOFF
      ? { ...existing, misses: 0, pause: TOOL_MISS_PAUSE }
      : { ...existing, misses, answered };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(next), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // Best-effort: an unwritable counter degrades to "keep asking", which is
    // today's behaviour rather than a new failure mode.
  }
}

/**
 * How many edits in one turn may be answered from their text. The turn's prompt
 * already brought the rules its words reach; an edit's text adds the odd rule the
 * prompt missed. Past this, an edit is answered only with the rules tied to its
 * file, as a Read is: an agent that rewrote 34 files in one turn was handed a rule
 * per file, each matched on words its changes shared with the rule by chance.
 */
export const TEXT_PULLS_PER_TURN = 2;

/** True while this turn may still have an edit answered from its text. */
export function textPullsLeft(sessionId) {
  const used = Number(readJsonFile(firedKeysPathFor(sessionId))?.textPulls) || 0;
  return used < TEXT_PULLS_PER_TURN;
}

/** Counts one edit answered from its text this turn. */
export function noteTextPull(sessionId) {
  writeTextPulls(sessionId, (used) => used + 1);
}

/** A new prompt is a new turn: its edits may be answered from their text again. */
export function newTextPullTurn(sessionId) {
  writeTextPulls(sessionId, () => 0);
}

function writeTextPulls(sessionId, next) {
  const path = firedKeysPathFor(sessionId);
  const existing = readJsonFile(path);
  // Nothing written yet and nothing to reset: no file for a session that edited nothing.
  if (existing === null && next(0) === 0) return;
  const used = Number(existing?.textPulls) || 0;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ ...(existing ?? {}), textPulls: next(used) }), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // An unwritable counter keeps asking from the text, today's behaviour.
  }
}

/**
 * True when this lookup falls in a pause, and then it counts against the pause.
 * Asked BEFORE `claimFiredKey`, so a skipped file stays unclaimed and asks once
 * the pause is over. A key already claimed would not ask anyway, so a re-edit of
 * the same file does not use up the pause.
 */
export function toolLookupPaused(sessionId, key) {
  const path = firedKeysPathFor(sessionId);
  const existing = readJsonFile(path);
  const pause = Number(existing?.pause) || 0;
  if (pause <= 0) return false;
  if (Array.isArray(existing?.keys) && existing.keys.includes(key)) return false;
  try {
    writeFileSync(path, JSON.stringify({ ...existing, pause: pause - 1 }), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // An unwritable counter ends the pause early rather than never.
    return false;
  }
  return true;
}
