// The hooks' HTTP calls, and the bearer's self-heal when the server answers 401.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityMcpConfigPath, copilotMcpConfigPath, geminiSettingsPath, readOpenCodeBearer, isKeySafeApiBase, readActiveCredential, readUsableAuth, resolveMintProvider, setCodexAuthorization, stripJsonComments } from './_credentials.mjs';
import { CLAUDE_MCP_CONFIG_PATH, CLAUDE_SETTINGS_PATH, CODEX_CONFIG_PATH, CURSOR_MCP_PATH, HARBOR_DIR, HARBOR_HOME_IS_OWN, HARBOR_MCP_KEY, REQUEST_TIMEOUT_MS, readJsonFile } from './_home.mjs';
import { lockWithin, tryLock, writeAtomicSync } from './_lock.mjs';

// ---- self-healing bearer -----------------------------------------------------
// A 401 is healed from the hook, which already runs on every prompt, so no background
// process is needed to keep a token alive. This file may import nothing outside Node's
// built-ins, so the lock protocol, the settings merge and the one-key TOML replacement are
// re-implemented here; keep them byte-compatible with `packages/cli/src/lock.ts`,
// `src/providers/claude.ts` and `src/providers/codex.ts`.

/** One heal attempt per process - a prompt must never become a retry loop. */
let healAttempted = false;
/** The one re-mint's promise, shared by every caller in this process. */
let healResult = Promise.resolve(null);

/**
 * A runner token the server refused to refresh is not offered again by every hook. Each hook
 * is its own process, so `healAttempted` holds for one prompt or tool call, and a revoked
 * sign-in would send `/auth/runner-token/refresh` on every one of them. That route shares the
 * backend's per-IP sign-in limit (5 in 15 minutes) with signing in.
 *
 * The refusal is noted in `~/.harbor/refresh-refused.json` against a fingerprint of the token
 * (never the token), and holds for an hour after a 401 and 15 minutes after a 429. A new
 * sign-in writes a new token, so it is asked about at once.
 */
const REFRESH_REFUSED_FILE = 'refresh-refused.json';
const REFRESH_REFUSAL_HOLD_MS = { 401: 60 * 60_000, 429: 15 * 60_000 };

function tokenFingerprint(token) {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

/** The status the server last refused this runner token's refresh with, while it holds, or null. */
function refreshRefusal(runnerToken, now = Date.now()) {
  const note = readJsonFile(join(HARBOR_DIR, REFRESH_REFUSED_FILE));
  if (!note || note.token !== tokenFingerprint(runnerToken)) return null;
  const hold = REFRESH_REFUSAL_HOLD_MS[note.status];
  const at = Date.parse(note.at);
  // A note from the future (a clock set back) holds nothing.
  if (hold === undefined || !Number.isFinite(at) || at > now || now - at >= hold) return null;
  return note.status;
}

function noteRefreshRefusal(runnerToken, status) {
  try {
    writeAtomicSync(
      join(HARBOR_DIR, REFRESH_REFUSED_FILE),
      `${JSON.stringify({ token: tokenFingerprint(runnerToken), status, at: new Date().toISOString() })}\n`
    );
  } catch {
    // Best effort: without the note the next hook asks once more, as it always did.
  }
}

/** How long the heal waits for `auth.json`'s lock before giving the rotation up. */
const AUTH_LOCK_WAIT_MS = 1_000;

/**
 * Store a runner token this hook just rotated, if nothing else changed the sign-in.
 *
 * A dropped rotation is costly: the server ends a token renewed twice outside its 30s grace,
 * so the old token left on disk would be renewed again, read as reuse, and sign the machine
 * out. So this waits briefly for a busy lock instead of giving up.
 *
 * It re-reads under the lock and writes only over the token it rotated from, because a
 * `harbor login` or a parallel heal may have written a newer sign-in since. Every other
 * field comes from the file as it is now. Same rule as the CLI's `writeAuthKeepingRenewedToken`.
 */
function persistRotatedRunnerToken(rotatedFrom, runnerToken) {
  const path = join(HARBOR_DIR, 'auth.json');
  try {
    const release = lockWithin(path, AUTH_LOCK_WAIT_MS);
    if (!release) return;
    try {
      const onDisk = readJsonFile(path);
      if (!onDisk || onDisk.runnerToken !== rotatedFrom) return;
      writeAtomicSync(path, `${JSON.stringify({ ...onDisk, runnerToken }, null, 2)}\n`);
    } finally {
      release();
    }
  } catch {
    // A rotation we failed to persist still works for this call. Failing here is a
    // blocked prompt, which is worse.
  }
}

/**
 * Re-mint the MCP bearer and write it back into the agent's own config -
 * `~/.claude.json` for Claude, and `~/.claude/settings.json` too while a
 * half-migrated machine may still carry the entry there.
 *
 * Returns the new `Authorization` header value, or null when healing is not
 * possible - no stored credential, an expired runner token, a server that says
 * no. Null is a normal outcome, not an error: the caller falls back to exactly
 * the previous behaviour (exit 0, no injection) and `harbor doctor` is what turns
 * that silence into a sentence.
 */
async function healAuthHeader() {
  // One re-mint per process, and every caller gets ITS result: the requests a prompt
  // fires side by side (recall, the handoff check, the session event) 401 together,
  // and a guard that answered the second caller null left that request dead even
  // though the first one had just healed the credential.
  if (healAttempted) return healResult;
  healAttempted = true;
  healResult = healAuthHeaderOnce();
  return healResult;
}

/**
 * Whether the hooks may send `auth.json`'s token to its `apiUrl` and keep what
 * comes back. A moved `HARBOR_HOME` can be a folder a repo ships, whose
 * `auth.json` names any host; then only a key-safe URL is trusted, the rule
 * the synced settings already follow.
 */
export function authApiIsTrusted(auth, ownHome = HARBOR_HOME_IS_OWN) {
  return ownHome || isKeySafeApiBase(auth.apiUrl);
}

async function healAuthHeaderOnce() {
  const auth = readUsableAuth();
  if (!auth || !authApiIsTrusted(auth)) return null;
  const apiUrl = auth.apiUrl.replace(/\/+$/, '');

  // Rotate the runner token first. It is the shorter-lived of the two (7 days
  // against the MCP token's 365), so a heal that only re-mints would work today
  // and fail next week for a reason the user could not connect to anything.
  let runnerToken = auth.runnerToken;
  const refusedBefore = refreshRefusal(runnerToken);
  if (refusedBefore === 401) return null;
  const rotated =
    refusedBefore === null
      ? await postJsonRaw(`${apiUrl}/auth/runner-token/refresh`, `Bearer ${runnerToken}`, {})
      : null;
  if (rotated?.status === 401 || rotated?.status === 429) noteRefreshRefusal(runnerToken, rotated.status);
  if (rotated?.status === 200 && typeof rotated.body?.token === 'string') {
    const rotatedFrom = runnerToken;
    runnerToken = rotated.body.token;
    persistRotatedRunnerToken(rotatedFrom, runnerToken);
  } else if (rotated?.status === 401) {
    return null; // the sign-in has genuinely expired - `harbor login`.
  }

  // ONE read, feeding both the mint and the write-back. The credential we sent,
  // the provider we mint under and the file we persist into must be the same
  // agent's, or the new bearer lands on a connection row the 401'd session never
  // uses and the next prompt 401s again.
  const active = readActiveCredential();

  const minted = await postJsonRaw(
    `${apiUrl}/workspaces/${encodeURIComponent(auth.workspaceId)}/context/setup/token`,
    `Bearer ${runnerToken}`,
    {
      provider: resolveMintProvider(
        active.agent === 'claude',
        active.agent === 'codex',
        active.agent === 'cursor',
        active.agent === 'copilot',
        active.agent === 'gemini',
        active.agent === 'opencode',
        active.agent === 'antigravity'
      ),
    }
  );
  const token = minted?.body?.data?.token;
  if (minted?.status !== 201 && minted?.status !== 200) return null;
  if (typeof token !== 'string' || token === '') return null;

  persistHealedBearer(`Bearer ${token}`, active.agent);
  return `Bearer ${token}`;
}

/**
 * Write a healed bearer back into the config it was read from; `agent` is
 * `readActiveCredential`'s answer, never a fresh decision.
 *
 * Nothing is created here. Both writers only replace a value they can already see: creating an
 * entry from a hook would mean guessing the MCP URL, and a wrong URL is worse than no entry.
 * `agent === null` means neither config was readable, so there is nothing to replace.
 *
 * Failure is silent by construction: the header we return is good for this prompt whether or
 * not it survives to the next one, and a hook that throws is a blocked prompt.
 */
function persistHealedBearer(headerValue, agent) {
  if (agent === 'claude') persistClaudeBearer(headerValue);
  else if (agent === 'codex') persistCodexBearer(headerValue);
  else if (agent === 'cursor') persistCursorBearer(headerValue);
  else if (agent === 'copilot') persistMcpServersBearer(copilotMcpConfigPath(), headerValue);
  else if (agent === 'gemini') persistMcpServersBearer(geminiSettingsPath(), headerValue);
  else if (agent === 'opencode') persistOpenCodeBearer(headerValue);
  else if (agent === 'antigravity') persistMcpServersBearer(antigravityMcpConfigPath(), headerValue);
}

/**
 * OpenCode's config is JSONC and people comment it, so it is never re-serialised: the old
 * header's exact JSON string is replaced in the text, and only when it appears once. Any
 * other shape is left for the next `harbor init`.
 */
function persistOpenCodeBearer(headerValue) {
  const found = readOpenCodeBearer();
  if (found === null) return;
  const release = tryLock(found.path);
  if (!release) return;
  try {
    const raw = readFileSync(found.path, 'utf8');
    const old = JSON.stringify(found.header);
    if (raw.split(old).length !== 2) return;
    writeAtomicSync(found.path, raw.replace(old, () => JSON.stringify(headerValue)));
  } catch {
    /* the header we return is still good for this prompt */
  } finally {
    release();
  }
}

/**
 * Copilot's `mcp-config.json`, Gemini's `settings.json` or Antigravity's `mcp_config.json`:
 * replace the same key, in JSON.
 * Cursor's rules exactly (`persistCursorBearer`): replace only, never create, and decline a
 * file carrying comments rather than re-serialise them away.
 */
function persistMcpServersBearer(path, headerValue) {
  const release = tryLock(path);
  if (!release) return;
  try {
    const raw = readFileSync(path, 'utf8');
    const stripped = stripJsonComments(raw);
    if (stripped !== raw) return; // comments present: see `persistCursorBearer`
    const root = JSON.parse(stripped);
    if (root === null || typeof root !== 'object' || Array.isArray(root)) return;
    const servers = root.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return;
    const previous = servers[HARBOR_MCP_KEY];
    // `url`, or `serverUrl` where Antigravity CLI keeps it (`agy mcp add` writes that key).
    if (!previous || typeof previous !== 'object' || (typeof previous.url !== 'string' && typeof previous.serverUrl !== 'string')) {
      return;
    }
    servers[HARBOR_MCP_KEY] = {
      ...previous,
      headers: { ...(previous.headers ?? {}), Authorization: headerValue },
    };
    writeAtomicSync(path, `${JSON.stringify(root, null, 2)}\n`);
  } catch {
    /* the header we return is still good for this prompt */
  } finally {
    release();
  }
}

/**
 * Replace the MCP entry's `Authorization` wherever Claude's entry lives.
 *
 * Both files are attempted and the `previous` guard below makes the miss free:
 * a file without our entry is left untouched, so this is "heal the one that has
 * it" rather than "write two copies". A half-migrated machine has exactly one.
 */
function persistClaudeBearer(headerValue) {
  persistClaudeBearerIn(CLAUDE_MCP_CONFIG_PATH, headerValue);
  persistClaudeBearerIn(CLAUDE_SETTINGS_PATH, headerValue);
}

function persistClaudeBearerIn(path, headerValue) {
  const release = tryLock(path);
  if (!release) return; // usable now, persisted next prompt
  try {
    let root = {};
    try {
      const raw = readFileSync(path, 'utf8');
      if (raw.trim() !== '') root = JSON.parse(raw);
    } catch {
      root = {};
    }
    if (root === null || typeof root !== 'object' || Array.isArray(root)) return;
    const servers =
      root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
        ? root.mcpServers
        : {};
    const previous = servers[HARBOR_MCP_KEY];
    if (!previous || typeof previous !== 'object' || typeof previous.url !== 'string') {
      return;
    }
    servers[HARBOR_MCP_KEY] = {
      ...previous,
      headers: { ...(previous.headers ?? {}), Authorization: headerValue },
    };
    root.mcpServers = servers;
    writeAtomicSync(path, `${JSON.stringify(root, null, 2)}\n`);
  } catch {
    /* the header we return is still good for this prompt */
  } finally {
    release();
  }
}

/**
 * `~/.codex/config.toml`: replace the same key, in TOML. Without this a Codex-only user would
 * heal for the current prompt and discard the result, paying a rotate and a mint on every
 * later prompt, because each agent has its own bearer (`MINT_PROVIDER`).
 */
function persistCodexBearer(headerValue) {
  const release = tryLock(CODEX_CONFIG_PATH);
  if (!release) return;
  try {
    const raw = readFileSync(CODEX_CONFIG_PATH, 'utf8');
    const next = setCodexAuthorization(raw, headerValue);
    if (next === null || next === raw) return;
    writeAtomicSync(CODEX_CONFIG_PATH, next);
  } catch {
    /* the header we return is still good for this prompt */
  } finally {
    release();
  }
}

/**
 * `~/.cursor/mcp.json`: replace the same key, in JSON. As with the other two, replace only,
 * never create: creating an entry from a hook means guessing the MCP URL, and a wrong URL
 * starts a server that cannot answer.
 *
 * It refuses a commented file. Cursor reads JSONC, so the user may have comments here, and
 * re-serialising would delete them silently. A heal that declines to write is a bearer that
 * is good for this session and re-minted next session. The CLI writer takes the same position
 * (`assertRoundTrips` in `providers/cursor.ts`).
 */
function persistCursorBearer(headerValue) {
  const release = tryLock(CURSOR_MCP_PATH);
  if (!release) return;
  try {
    const raw = readFileSync(CURSOR_MCP_PATH, 'utf8');
    const stripped = stripJsonComments(raw);
    if (stripped !== raw) return; // comments present - see the note above
    const root = JSON.parse(stripped);
    if (root === null || typeof root !== 'object' || Array.isArray(root)) return;
    const servers = root.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return;
    const previous = servers[HARBOR_MCP_KEY];
    if (!previous || typeof previous !== 'object' || typeof previous.url !== 'string') {
      return;
    }
    servers[HARBOR_MCP_KEY] = {
      ...previous,
      headers: { ...(previous.headers ?? {}), Authorization: headerValue },
    };
    writeAtomicSync(CURSOR_MCP_PATH, `${JSON.stringify(root, null, 2)}\n`);
  } catch {
    /* the header we return is still good for this prompt */
  } finally {
    release();
  }
}

/**
 * GET JSON with the same hard timeout and the same never-throws contract.
 *
 * Raw like `postJsonRaw`: no 401 heal. Its first caller runs on the allowlist-miss
 * path, where a stale credential should degrade to "learned nothing" - a heal
 * there would spend the prompt budget re-minting a bearer for a repo we may be
 * about to ignore anyway. The guardrail refresh is the other: it runs in the
 * background, and a refused credential gets another turn 30 seconds later.
 */
/**
 * {@link getJsonRaw} with {@link postJson}'s one heal-and-replay on a 401, for a read the
 * person is waiting on (the handoff check on a session's first prompt).
 */
export async function getJson(url, authHeader, timeoutMs = REQUEST_TIMEOUT_MS) {
  const first = await getJsonRaw(url, authHeader, timeoutMs);
  if (first?.status !== 401) return first;
  const healed = await healAuthHeader();
  if (!healed) return first;
  return getJsonRaw(url, healed, timeoutMs);
}

export async function getJsonRaw(url, authHeader, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { authorization: authHeader },
      signal: controller.signal,
    });
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** `postJson` without the heal, so the heal itself cannot recurse. */
async function postJsonRaw(url, authHeader, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST JSON with a hard timeout. Returns `{ status, body, headers }` (body parsed
 * only on 200) or null on any network error / timeout. Never throws.
 *
 * On a 401 it tries ONCE to re-mint the bearer and replays the request. The
 * replay is what makes the difference visible: without it a revoked token turns
 * the whole loop off silently and stays off.
 */
export async function postJson(url, authHeader, body, timeoutMs) {
  const first = await postJsonOnce(url, authHeader, body, timeoutMs);
  if (first?.status !== 401) return first;
  const healed = await healAuthHeader();
  if (!healed) return first;
  return postJsonOnce(url, healed, body, timeoutMs);
}

/**
 * Why the last `postJsonOnce` returned null, for the row the caller is about to write.
 * Module-level for the same reason `recallOrigin` is: a hook process handles exactly one
 * event.
 *
 * Without it the outcome log cannot be read: a timeout abort, a DNS failure and a TLS error
 * would all land as the same `request-failed` row, and nothing could say whether the backend
 * or the local network was at fault.
 */
let lastRequestError = null;

/** The last transport failure's cause, or `'network'` when it can't be named. */
export function lastRequestFailureReason() {
  return lastRequestError ?? 'network';
}

/**
 * Name a fetch rejection in ONE token, safe to append to an outcome `detail`.
 *
 * The timeout is the case worth separating: it is the most likely of the three
 * (4s under Claude Code's 8s hook cap) and the only one that is ours to fix.
 * undici hangs the real cause off `err.cause.code` (`ENOTFOUND`, `ECONNREFUSED`,
 * `ECONNRESET`); `err.name` is the fallback.
 */
function describeFetchError(err) {
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return 'timeout';
  const code = err?.cause?.code ?? err?.code;
  if (typeof code === 'string' && code !== '') return code;
  return typeof err?.name === 'string' && err.name !== '' ? err.name : 'network';
}

export async function postJsonOnce(url, authHeader, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs ?? REQUEST_TIMEOUT_MS
  );
  lastRequestError = null;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authHeader,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let parsed = null;
    if (res.status === 200) {
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
    }
    // `headers` too, because a 204 has nothing else: the bundle names the Space a
    // person is not in on one (`notInSpaceOf` in `session-context.mjs`).
    return { status: res.status, body: parsed, headers: res.headers };
  } catch (err) {
    lastRequestError = describeFetchError(err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
