// Per-session markers in `~/.harbor/cli-sessions/<sid>.json`: what recall served
// and what the report already sent.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { closeSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { MAX_MCP_SERVED_KEYS } from './_citations.mjs';
import { CLI_SESSIONS_DIR, MARKER_TTL_MS, readJsonFile } from './_home.mjs';
import { lockWithin, writeAtomicSync } from './_lock.mjs';

// ---- per-session markers (~/.harbor/cli-sessions/<sid>.json) ----------------
// The marker is the client's memory that a session was seen and may still need an end-report,
// and the first-prompt sentinel. It holds no atomIds (reinforcement is server-authoritative).
// It is never deleted on report, because the read gate is its existence: it flips
// `reported: true` and is GC'd by age. It also carries the recall `signature`, the
// `transcriptPath` the next drain scrapes, `lastSeenAt` (the liveness signal), and `reportKey`.

/** Filesystem-safe marker filename for a Claude Code session id. */
function markerFileName(sessionId) {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${safe}.json`;
}

export function markerPathFor(sessionId) {
  return join(CLI_SESSIONS_DIR, markerFileName(sessionId));
}

export function readMarker(path) {
  return readJsonFile(path);
}

/** How long a marker write waits for another hook writing the same marker. */
const MARKER_LOCK_WAIT_MS = 250;

/**
 * Read-modify-write one session marker under the hooks' lock, atomically.
 *
 * Every marker write is a whole-file rewrite of a copy read moments earlier, and several
 * hooks write the same file. Unlocked, a tool hook that read the marker before
 * `session-compact.mjs` latched `contextReset` would write its copy back and lose the latch.
 * So the marker is re-read inside the lock, and the write is a rename.
 *
 * `transform(existing)` returns the marker to write, or null to write nothing. A lock still
 * busy after the bound skips the write; a write that must land anyway (`landWhenBusy`) falls
 * back to the unlocked re-read and write.
 */
function patchMarker(path, transform, { landWhenBusy = false } = {}) {
  try {
    const release = lockWithin(path, MARKER_LOCK_WAIT_MS);
    if (release === null && !landWhenBusy) return;
    try {
      const next = transform(readMarker(path));
      if (next === null || next === undefined) return;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeAtomicSync(path, JSON.stringify(next));
    } finally {
      release?.();
    }
  } catch {
    // best-effort: a missed marker write costs a duplicate (idempotent) report or a
    // repeated re-scan, never a blocked prompt.
  }
}

export function writeMarker(sessionId, reported, signature, transcriptPath) {
  // Lands even on a busy lock, as it always did: this is the write that CREATES the
  // marker, and a session without one never reports.
  patchMarker(markerPathFor(sessionId), (existing) => {
        // Read-modify-write: preserve an existing `createdAt` (a re-write must not reset the
        // drain-TTL clock) and any prior `signature` / `transcriptPath` when none is passed.
    const marker = {
      sessionId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      // Any write of this session's own marker is proof it is alive.
      lastSeenAt: new Date().toISOString(),
      reported: Boolean(reported),
    };
    if (Array.isArray(signature)) {
      marker.signature = signature;
    } else if (Array.isArray(existing?.signature)) {
      marker.signature = existing.signature;
    }
    const path =
      typeof transcriptPath === 'string' && transcriptPath !== ''
        ? transcriptPath
        : existing?.transcriptPath;
    if (typeof path === 'string' && path !== '') marker.transcriptPath = path;
        // Carried forward explicitly, because this builds a fresh object and anything not named
        // here is dropped on every write. Losing `scanOffset` re-scans 4 MB and can re-fire on a
        // boundary already handled; losing `deliveredAt` makes the session forget it ever had
        // context to lose.
    if (typeof existing?.deliveredAt === 'string') {
      marker.deliveredAt = existing.deliveredAt;
    }
    if (typeof existing?.scanOffset === 'number') {
      marker.scanOffset = existing.scanOffset;
    }
    if (existing?.contextReset === true) marker.contextReset = true;
    // Losing `barAt` only costs the short capture line (`captureBarHeld`), but a
    // fresh object drops it all the same.
    if (typeof existing?.barAt === 'string') marker.barAt = existing.barAt;
    // Carried for the same reason as the two above, and
    // it is the same trap: this builds a FRESH object, so a field nobody names
    // here is silently dropped on every write. Losing the known-empty set means
    // the session starts re-asking questions the ranker has already answered
    // with nothing, which is the cost the cache exists to remove.
    if (Array.isArray(existing?.emptyAsk)) marker.emptyAsk = existing.emptyAsk;
        // `failureNoticedAt` is carried too: losing it means a session that failed, recovered and
        // failed again tells the person twice. `redeliveryAttempts` is only safe to lose because
        // `updateMarkerRecall` rewrites it later on the same turn, which depends on statement order.
    if (typeof existing?.redeliveryAttempts === 'number') {
      marker.redeliveryAttempts = existing.redeliveryAttempts;
    }
    if (typeof existing?.failureNoticedAt === 'string') {
      marker.failureNoticedAt = existing.failureNoticedAt;
    }
    // The sixth. Losing `repairedAt` re-opens the double repair: a boundary the
    // host appended after the last repair reads as a new compaction again.
    if (typeof existing?.repairedAt === 'string') {
      marker.repairedAt = existing.repairedAt;
    }
    // The seventh. Losing `reportKey` re-sends, at the next turn's end, a report the server
    // already has: harmless, since it merges, but a request for nothing.
    if (typeof existing?.reportKey === 'string') marker.reportKey = existing.reportKey;
    // The eighth. Losing `toolServedKeys` sends a later prompt the facts this
    // session's `harbor_get_knowledge` calls already served.
    if (Array.isArray(existing?.toolServedKeys)) {
      marker.toolServedKeys = existing.toolServedKeys;
    }
    return marker;
  }, { landWhenBusy: true });
}

/**
 * Fold a new recall `signature` into an EXISTING marker (best-effort RMW),
 * preserving `reported` + `createdAt`. Called on a per-turn delta fire. No-op
 * if the marker is gone (a marker-less session never engaged, so has nothing to
 * update).
 */
export function updateMarkerSignature(sessionId, signature) {
  patchMarker(markerPathFor(sessionId), (marker) =>
    marker
      ? {
          ...marker,
          lastSeenAt: new Date().toISOString(),
          signature: Array.isArray(signature) ? signature : [],
        }
      : null
  );
}

/**
 * Record the tokens of a delta query the ranker answered with nothing, so the
 * session stops re-asking it. - see `askedAndEmpty`.
 *
 * Best-effort RMW like its siblings; a no-op on a missing marker, because a
 * marker-less session has no delta path to suppress.
 */
export function updateMarkerEmptyAsk(sessionId, emptyAsk) {
  patchMarker(markerPathFor(sessionId), (marker) =>
    marker
      ? {
          ...marker,
          lastSeenAt: new Date().toISOString(),
          emptyAsk: Array.isArray(emptyAsk) ? emptyAsk : [],
        }
      : null
  );
}

/**
 * Merge the context-durability fields into an existing marker (best-effort RMW).
 *
 * `scanOffset` is written on every prompt but `deliveredAt` only when a block actually reached
 * the model, and that asymmetry is the design. Advancing the offset unconditionally stops one
 * compaction from being re-detected on every later prompt; stamping `deliveredAt` only on a
 * real delivery stops a session that was never served anything from re-delivering nothing.
 *
 * No-op if the marker is gone: a marker-less session never engaged.
 */
export function updateMarkerRecall(sessionId, patch) {
  // The compact hook's latch lands even on a busy lock: one compaction it misses is
  // context the agent never gets back, while every other field here is rewritten on
  // the next prompt.
  patchMarker(markerPathFor(sessionId), (marker) => (marker ? recallPatched(marker, patch) : null), {
    landWhenBusy: patch?.contextReset === true,
  });
}

function recallPatched(marker, patch) {
  const next = { ...marker, lastSeenAt: new Date().toISOString() };
  if (typeof patch?.scanOffset === 'number' && Number.isFinite(patch.scanOffset)) {
    next.scanOffset = patch.scanOffset;
  }
  if (typeof patch?.deliveredAt === 'string') next.deliveredAt = patch.deliveredAt;
    // How many times this session has re-tried a repair whose request failed. Written on every
    // prompt that reaches here, `0` included, because resetting it gives a second compaction its
    // own attempt. A negative or fractional value is ignored rather than clamped: the only writer
    // is this hook, so a bad one means a corrupt marker, and inventing a number would hide that.
  if (
    typeof patch?.redeliveryAttempts === 'number' &&
    Number.isInteger(patch.redeliveryAttempts) &&
    patch.redeliveryAttempts >= 0
  ) {
    next.redeliveryAttempts = patch.redeliveryAttempts;
  }
  // Set once, the first time this session tells the person a read failed.
  // Never cleared: the field IS the latch, and a second line is noise.
  if (typeof patch?.failureNoticedAt === 'string') {
    next.failureNoticedAt = patch.failureNoticedAt;
  }
  // When this session last repaired a compaction. A compaction record older
  // than it belongs to that repair (see `scanForContextTruncation`).
  if (typeof patch?.repairedAt === 'string') next.repairedAt = patch.repairedAt;
  // When `captureBar()` last went out in this session (`captureBarHeld`). `null`
  // drops it: a compaction takes the bar away (`session-compact.mjs`).
  if (typeof patch?.barAt === 'string') next.barAt = patch.barAt;
  else if (patch?.barAt === null) delete next.barAt;
  // The served keys of this session's own `harbor_get_knowledge` answers
  // (`mergeToolServedKeys`), whole each time: the caller merged them.
  if (Array.isArray(patch?.toolServedKeys)) {
    next.toolServedKeys = patch.toolServedKeys.slice(-MAX_MCP_SERVED_KEYS);
  }
  // The host's own compaction event, latched here for the next prompt to
  // read. `false` must be settable, not just `true` - clearing the latch is
  // what makes one compaction produce one re-delivery.
  if (typeof patch?.contextReset === 'boolean') {
    if (patch.contextReset) next.contextReset = true;
    else delete next.contextReset;
  }
  return next;
}

/**
 * Does this session's agent still hold `captureBar()`? Then the capture pass can send the short trigger.
 *
 * Only on proof: `barAt` says the bar went out, and a compaction drops the stamp
 * (`session-compact.mjs`), so only the prompt that re-sends the bar sets it again. The
 * `contextReset` latch alone is not enough, since under Cursor an edit can clear it without
 * re-sending the bar. No marker, no stamp or a latched compaction answers false, and the pass
 * sends the full line.
 *
 * @param {string} sessionId
 * @returns {boolean}
 */
export function captureBarHeld(sessionId) {
  const marker = readMarker(markerPathFor(sessionId));
  return typeof marker?.barAt === 'string' && marker.contextReset !== true;
}

/** How much of a transcript's end `transcriptHostVersion` reads. */
const HOST_VERSION_TAIL_BYTES = 64 * 1024;
const HOST_VERSION_RE = /"version":"(\d+)\.(\d+)\.(\d+)/g;

/**
 * The host's version as its own transcript records it (Claude Code stamps
 * `"version":"2.1.318"` on every record), or null when the tail names none.
 * The last match wins, so a session that outlived an update reads the new one.
 *
 * @param {string} transcriptPath
 * @returns {[number, number, number]|null}
 */
export function transcriptHostVersion(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return null;
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = statSync(transcriptPath).size;
    const start = Math.max(0, size - HOST_VERSION_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    let last = null;
    for (const match of buffer.toString('utf8').matchAll(HOST_VERSION_RE)) last = match;
    return last === null ? null : [Number(last[1]), Number(last[2]), Number(last[3])];
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Bytes of a Codex rollout's first line read for its `source`; it sits near the start. */
const CODEX_META_HEAD_BYTES = 16 * 1024;
const CODEX_EXEC_META_RE = /^\{[^\n]*"type":"session_meta"[^\n]*"source":"exec"/;

/**
 * True for a headless `codex exec` run. Its rollout opens with a `session_meta` line whose
 * `source` is `"exec"` (`"vscode"` under the terminal app and Codex's desktop app). A Stop block
 * there continues the run, and what the agent says last is what `codex exec` hands back, so
 * the capture pass's reply would become the script's result. Nobody is there to read one anyway.
 *
 * @param {string} transcriptPath
 * @returns {boolean}
 */
export function codexHeadless(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !basename(transcriptPath).startsWith('rollout-')) return false;
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buffer = Buffer.alloc(CODEX_META_HEAD_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return CODEX_EXEC_META_RE.test(buffer.toString('utf8', 0, read));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** True when `version` is at least `floor`, compared part by part. */
export function versionAtLeast(version, floor) {
  if (!Array.isArray(version)) return false;
  for (let i = 0; i < floor.length; i++) {
    if (version[i] !== floor[i]) return version[i] > floor[i];
  }
  return true;
}

/**
 * Refresh this session's liveness stamp and nothing else. Called on every prompt, including the
 * quiet turns that fire no network call, because a session that only stamps itself when it
 * re-reads context looks dead for the whole gap. No-op if the marker is gone (a marker-less
 * session is invisible to the drain anyway).
 */
export function touchMarker(sessionId) {
  patchMarker(markerPathFor(sessionId), (marker) =>
    marker ? { ...marker, lastSeenAt: new Date().toISOString() } : null
  );
}

/**
 * Remember the citation report that just landed (best-effort RMW), so the next turn's end sends
 * only a report that says something new. No-op if the marker is gone.
 */
export function updateMarkerReportKey(sessionId, reportKey) {
  patchMarker(markerPathFor(sessionId), (marker) => (marker ? { ...marker, reportKey } : null));
}

/**
 * Flip an existing marker's `reported` flag (best-effort).
 *
 * `explicitPath` exists for the drain: a marker in the legacy dir would stay
 * un-stamped if the current path were stamped instead, and be re-drained on every
 * prompt until it ages out. `listMarkers` already knows where it found each one, so it
 * passes that back rather than making us guess.
 */
export function markReported(sessionId, explicitPath) {
  patchMarker(explicitPath || markerPathFor(sessionId), (marker) =>
    marker ? { ...marker, reported: true } : null
  );
}

/**
 * List `{ sessionId, path, reported, createdAt, transcriptPath }` for every
 * marker, GC-ing any older than
 * `MARKER_TTL_MS` as a side effect (keeps the dir bounded without a separate job).
 */
export function listMarkers() {
  const out = [];
  const entries = [];
  try {
    for (const name of readdirSync(CLI_SESSIONS_DIR)) entries.push([CLI_SESSIONS_DIR, name]);
  } catch {
    /* dir doesn't exist, so nothing to drain from it */
  }
  if (entries.length === 0) return out;
  const now = Date.now();
  for (const [dir, name] of entries) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    const marker = readMarker(path);
    if (!marker || typeof marker.sessionId !== 'string') continue;
    const created = Date.parse(marker.createdAt ?? '');
    if (Number.isFinite(created) && now - created > MARKER_TTL_MS) {
      // Stale - GC it and skip. (The server prunes its served-set independently
      // via pruneStaleSessionRetrievals, so a replayed report would no-op anyway.)
      // Its subagent sidecars (`_subagent.mjs`) and the titles the receipt kept
      // (`_receipt.mjs`) go with it: they belong to a session nothing will
      // report again.
      for (const doomed of [
        path,
        path.replace(/\.json$/, '.bundle'),
        path.replace(/\.json$/, '.subagents.jsonl'),
        path.replace(/\.json$/, '.served'),
      ]) {
        try {
          rmSync(doomed, { force: true });
        } catch {
          /* ignore */
        }
      }
      continue;
    }
    out.push({
      sessionId: marker.sessionId,
      path,
      reported: Boolean(marker.reported),
      createdAt: created,
      // Liveness. Falls back to `createdAt` on a marker without it, which
      // reads it as idle since creation, so it stays drainable.
      lastSeenAt: Number.isFinite(Date.parse(marker.lastSeenAt ?? ''))
        ? Date.parse(marker.lastSeenAt)
        : created,
      // May be absent. The drain must then omit `citedOrdinals` rather than
      // send `[]`; see `drainOtherSessions`.
      transcriptPath:
        typeof marker.transcriptPath === 'string' ? marker.transcriptPath : '',
    });
  }
  return out;
}
