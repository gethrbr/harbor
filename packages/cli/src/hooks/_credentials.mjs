// The bearer each agent's config holds, the repo key arm, and the synced
// allowlist the hooks read before they send anything.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROD_API_URL, PROD_MCP_URL } from './_edition.mjs';
import { CLAUDE_MCP_CONFIG_PATH, CLAUDE_SETTINGS_PATH, CODEX_CONFIG_PATH, CURSOR_MCP_PATH, HARBOR_DIR, HARBOR_HOME_IS_OWN, HARBOR_MCP_KEY, HOME, LAST_GOOD_SYNCED_ORIGINS_PATH, ORIGINS_REFRESH_INTERVAL_MS, ORIGINS_REFRESH_STAMP_PATH, SYNCED_ORIGINS_PATH, isOurCodexHeadersTable, readJsonFile } from './_home.mjs';
import { copilotDir, geminiDir, hookAgent } from './_host.mjs';
import { authApiIsTrusted, getJsonRaw } from './_http.mjs';
import { tryLock, writeAtomicSync } from './_lock.mjs';
import { OUTSIDE_REPOS_ORIGIN, normalizeOriginUrl } from './_origin.mjs';

/**
 * Where a key or bearer may go: production Harbor's API, the API this
 * environment points Harbor at (`HARBOR_API_URL`), or plain http to this
 * machine for a local stack. Exported for `parity.test.ts`, which pins it
 * against `isKeySafeApiBase` in `src/commands/init-repo.ts`.
 *
 * It cannot stop someone who controls the environment: they can set
 * `HARBOR_API_URL` as easily as `HARBOR_HOME`, and a repo's
 * `.claude/settings.json` that can set either can also run its own hook. It
 * stops a committed Harbor FILE from redirecting a key on its own.
 */
export function isKeySafeApiBase(apiBase, env = process.env) {
  return isHarborUrl(apiBase, PROD_API_URL, endpointOverride('API_URL', env));
}

/**
 * The same rule for an MCP url. KEEP IN SYNC with `isHarborMcpUrl` in
 * `src/commands/init-repo.ts`, which warns when the files it writes need the
 * environment's help to pass it.
 */
export function isHarborMcpUrl(mcpUrl, env = process.env) {
  return isHarborUrl(mcpUrl, PROD_MCP_URL, endpointOverride('MCP_URL', env));
}

/** `HARBOR_<suffix>`, as `resolveEndpoints` reads it. */
function endpointOverride(suffix, env = process.env) {
  return env[`HARBOR_${suffix}`]?.trim() || '';
}

function isHarborUrl(raw, prodUrl, override) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') {
    return url.host === hostOf(prodUrl) || (override !== '' && url.host === hostOf(override));
  }
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
  );
}

/** `host` (with any non-default port) of a URL, or null when it does not parse. */
export function hostOf(raw) {
  try {
    return new URL(raw).host;
  } catch {
    return null;
  }
}

export function readAuthHeader() {
  return readActiveCredential().header;
}

/**
 * The credential the hooks send and which agent it belongs to: one read, one decision,
 * `{ agent, header }`.
 *
 * The precedence lives here and nowhere else. It governs the bearer sent, the `provider` a
 * 401 re-mints under, and the file the healed value is written back into. If those were
 * separate expressions, one could change alone and the machine would send Codex's bearer,
 * mint under `claude_code` and persist into Claude's file. Divergence is the failure mode,
 * not order, so the order is read once and carried.
 */
export function readActiveCredential() {
    // An agent's bearer goes only to Harbor. Every request goes to `synced-origins.json`'s
    // `apiBase`, and a moved `HARBOR_HOME` lets a repo ship that file, so a foreign `apiBase`
    // in a moved home gets no bearer. The gate is here, not in `readSyncedConfig`, whose null
    // would also switch off the local guardrails. Only a moved home is checked: `~/.harbor`'s
    // `apiBase` is the server the person ran `harbor init` against, and no repo can ship it.
  const synced = readSyncedConfig();
  if (synced !== null && !HARBOR_HOME_IS_OWN && !isKeySafeApiBase(synced.apiBase)) {
    return { agent: null, header: null };
  }
    // The payload beats file order, and only for Cursor. Cursor stamps `cursor_version` on
    // every hook payload, including ones invoked through its Claude bridge, so without this
    // arm a Cursor session on a machine that also has Claude would authenticate, re-mint and
    // persist as `claude_code`. It is an override, not a shortcut: with no Cursor bearer on
    // disk, fall through to the normal order rather than send one that does not exist.
  if (hookAgent() === 'cursor') {
    const hinted = asBearer(readCursorAuthHeader());
    if (hinted !== null) return { agent: 'cursor', header: hinted };
  }
    // The same override for Copilot, on the variable Harbor's own Copilot entries set
    // (`hostIsCopilot`), with the same fall-through when no Copilot bearer is on disk.
  if (hookAgent() === 'copilot') {
    const hinted = asBearer(readCopilotAuthHeader());
    if (hinted !== null) return { agent: 'copilot', header: hinted };
  }
    // And for Gemini CLI, on the variable Harbor's own Gemini entries set (`hostIsGemini`).
  if (hookAgent() === 'gemini') {
    const hinted = asBearer(readGeminiAuthHeader());
    if (hinted !== null) return { agent: 'gemini', header: hinted };
  }
    // And for OpenCode, on the variable Harbor's own plugin sets (`hostIsOpenCode`).
  if (hookAgent() === 'opencode') {
    const hinted = asBearer(readOpenCodeAuthHeader());
    if (hinted !== null) return { agent: 'opencode', header: hinted };
  }
    // And for Antigravity CLI, on the variable every Harbor command in its `hooks.json` sets.
  if (hookAgent() === 'antigravity') {
    const hinted = asBearer(readAntigravityAuthHeader());
    if (hinted !== null) return { agent: 'antigravity', header: hinted };
  }
  const claude = asBearer(readClaudeAuthHeader());
  if (claude !== null) return { agent: 'claude', header: claude };
  const codex = asBearer(readCodexAuthHeader());
  if (codex !== null) return { agent: 'codex', header: codex };
  const cursor = asBearer(readCursorAuthHeader());
  if (cursor !== null) return { agent: 'cursor', header: cursor };
  // Last, so every machine that already worked keeps its order, and a Copilot-only
  // machine (no other config at all) still finds a bearer.
  const copilot = asBearer(readCopilotAuthHeader());
  if (copilot !== null) return { agent: 'copilot', header: copilot };
  const gemini = asBearer(readGeminiAuthHeader());
  if (gemini !== null) return { agent: 'gemini', header: gemini };
  const opencode = asBearer(readOpenCodeAuthHeader());
  if (opencode !== null) return { agent: 'opencode', header: opencode };
  const antigravity = asBearer(readAntigravityAuthHeader());
  if (antigravity !== null) return { agent: 'antigravity', header: antigravity };
  return { agent: null, header: null };
}

/**
 * The stored credential, or null when it is not one we can spend.
 *
 * An empty `workspaceId` is a reject: using it would build `/workspaces//context/...` and 404.
 *
 * One reader for both call sites, so the validity check cannot diverge between copies.
 */
export function readUsableAuth() {
  const auth = readJsonFile(join(HARBOR_DIR, 'auth.json'));
  if (
    !auth ||
    typeof auth.runnerToken !== 'string' ||
    typeof auth.workspaceId !== 'string' ||
    auth.workspaceId === '' ||
    typeof auth.apiUrl !== 'string'
  ) {
    return null;
  }
  return auth;
}

export function asBearer(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return raw.startsWith('Bearer ') ? raw : `Bearer ${raw}`;
}

/**
 * The bearer as written into the Claude MCP entry.
 *
 * `~/.claude.json` wins when both carry one: it is the file Claude Code
 * actually connects from, so on a half-migrated machine it holds the token the
 * live session is using.
 */
function readClaudeAuthHeader() {
  for (const path of [CLAUDE_MCP_CONFIG_PATH, CLAUDE_SETTINGS_PATH]) {
    const root = readJsonFile(path);
    const header = root?.mcpServers?.[HARBOR_MCP_KEY]?.headers?.Authorization;
    if (typeof header === 'string' && header.trim() !== '') return header;
  }
  return null;
}

/**
 * The bearer as written into `~/.cursor/mcp.json`.
 *
 * Cursor parses its config as JSONC, so this cannot be `readJsonFile`: a file with the user's
 * comments would read as absent and recall would go silently dead. `stripJsonComments` is the
 * same dialect the CLI writer implements, pinned by `parity.test.ts`.
 */
function readCursorAuthHeader() {
  let raw;
  try {
    if (!existsSync(CURSOR_MCP_PATH)) return null;
    raw = readFileSync(CURSOR_MCP_PATH, 'utf8');
  } catch {
    return null;
  }
  let root;
  try {
    root = JSON.parse(stripJsonComments(raw));
  } catch {
    return null;
  }
  const header = root?.mcpServers?.[HARBOR_MCP_KEY]?.headers?.Authorization;
  return typeof header === 'string' && header.trim() !== '' ? header : null;
}

/**
 * Copilot's `mcp-config.json`, under `COPILOT_HOME` when it is set (`copilotDir`).
 * KEEP IN SYNC with `resolveCopilotPaths` in `src/providers/copilot.ts`.
 */
export function copilotMcpConfigPath() {
  return join(copilotDir(), 'mcp-config.json');
}

/**
 * The bearer as `providers/copilot.ts` writes it into Copilot's `mcp-config.json`:
 * `mcpServers.harbor.headers.Authorization`.
 *
 * Read through `stripJsonComments` like Cursor's, though the writer emits strict
 * JSON: a person may annotate the file by hand, and a comment Copilot would forgive
 * must not read here as "no credential", recall silently dead.
 */
function readCopilotAuthHeader() {
  return readMcpServersBearer(copilotMcpConfigPath());
}

/**
 * Gemini CLI's `settings.json`, which holds its hooks and its MCP entry, under
 * `GEMINI_CLI_HOME` when it is set (`geminiDir`). KEEP IN SYNC with `resolveGeminiPaths`
 * in `src/providers/gemini-paths.ts`.
 */
export function geminiSettingsPath() {
  return join(geminiDir(), 'settings.json');
}

/**
 * OpenCode's config files, in the order `providers/opencode.ts` writes to the first
 * that exists: `OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else
 * `~/.config/opencode`, on every OS. Read at call time. KEEP IN SYNC with
 * `resolveOpenCodePaths` in `src/providers/opencode-paths.ts`.
 */
export function openCodeConfigFiles() {
  const own = process.env.OPENCODE_CONFIG_DIR?.trim();
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const dir = own ? own : join(xdg ? xdg : join(HOME, '.config'), 'opencode');
  return ['opencode.jsonc', 'opencode.json', 'config.json'].map((name) => join(dir, name));
}

/** JSONC as JSON: comments stripped, then trailing commas, strings left alone. */
export function jsoncAsJson(raw) {
  const text = stripJsonComments(raw);
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      out += text.slice(start, i + 1);
      continue;
    }
    if (ch === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) continue;
    out += ch;
  }
  return out;
}

/**
 * The OpenCode config file holding Harbor's bearer and the header itself, or null.
 * The entry is `mcp.harbor` (what Harbor writes), else 2.x's `mcp.servers.harbor`.
 */
export function readOpenCodeBearer() {
  for (const path of openCodeConfigFiles()) {
    let root;
    try {
      if (!existsSync(path)) continue;
      root = JSON.parse(jsoncAsJson(readFileSync(path, 'utf8')));
    } catch {
      continue;
    }
    const mcp = root?.mcp;
    const entry = mcp?.[HARBOR_MCP_KEY] ?? mcp?.servers?.[HARBOR_MCP_KEY];
    const header = entry?.headers?.Authorization;
    if (typeof header === 'string' && header.trim() !== '') return { path, header };
  }
  return null;
}

function readOpenCodeAuthHeader() {
  return readOpenCodeBearer()?.header ?? null;
}

/** The bearer `providers/gemini.ts` writes, in the same place Copilot's sits. */
function readGeminiAuthHeader() {
  return readMcpServersBearer(geminiSettingsPath());
}

/**
 * Antigravity CLI's MCP servers, `~/.gemini/config/mcp_config.json`, where
 * `providers/antigravity.ts` writes Harbor's entry as `agy mcp add` does. KEEP IN SYNC with
 * `resolveAntigravityPaths` there.
 */
export function antigravityMcpConfigPath() {
  return join(HOME, '.gemini', 'config', 'mcp_config.json');
}

function readAntigravityAuthHeader() {
  return readMcpServersBearer(antigravityMcpConfigPath());
}

/** `mcpServers.harbor.headers.Authorization` in a JSON file that may carry comments, or null. */
function readMcpServersBearer(path) {
  let raw;
  try {
    if (!existsSync(path)) return null;
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  let root;
  try {
    root = JSON.parse(stripJsonComments(raw));
  } catch {
    return null;
  }
  const header = root?.mcpServers?.[HARBOR_MCP_KEY]?.headers?.Authorization;
  return typeof header === 'string' && header.trim() !== '' ? header : null;
}

/**
 * Strip JSONC comments, honouring string literals.
 *
 * A regex cannot do this: `"url": "https://x/y//z"` contains `//` inside a
 * string, and a naive strip would truncate the user's server URL and then throw
 * on the malformed JSON - turning a working config into an unreadable one.
 *
 * KEEP IN SYNC with `stripJsonComments` in `src/providers/cursor.ts`. Two
 * copies for the usual reason (this file may import nothing outside Node's
 * built-ins), and `parity.test.ts` runs both over the same inputs.
 */
export function stripJsonComments(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < raw.length) {
        const c = raw[i];
        out += c;
        i += 1;
        if (c === '\\') {
          if (i < raw.length) {
            out += raw[i];
            i += 1;
          }
          continue;
        }
        if (c === '"') break;
      }
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Advance the TOML multi-line-string state across one line.
 *
 * Without this, a line scanner reads the inside of a string as structure. A `config.toml`
 * that documents an MCP setup in an `instructions = """..."""` value would make
 * `readCodexAuthHeader` lift a bearer out of the user's prose, and `setCodexAuthorization`
 * write the live token into the middle of it.
 *
 * Returns the open delimiter at the end of the line, or null. Single-line strings are skipped
 * so a `"""` inside one cannot open a block; `#` outside any string ends the line. Keep in
 * sync with `scanMultilineState` in `src/providers/codex.ts`.
 */
function scanTomlMultilineState(line, state) {
  const BASIC = '"""';
  const LITERAL = "'''";
  let open = state;
  let i = 0;
  while (i < line.length) {
    if (open !== null) {
      if (line.startsWith(open, i)) {
        open = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (line.startsWith(BASIC, i)) {
      open = BASIC;
      i += 3;
      continue;
    }
    if (line.startsWith(LITERAL, i)) {
      open = LITERAL;
      i += 3;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < line.length) {
        if (quote === '"' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return open;
}

/**
 * The bearer as written into `~/.codex/config.toml` under
 * `[mcp_servers.harbor.http_headers] Authorization`.
 *
 * These hooks run in the user's bare Node with no dependencies, so there is no
 * TOML parser, and none is needed. We only have to find a single key in a
 * single known table, so we scan for that table's header and read the first
 * `Authorization` inside it, stopping at the next table. Deliberately narrow: an
 * unparsable or absent file yields null and the hook no-ops (fail-closed).
 */
function readCodexAuthHeader() {
  let raw;
  try {
    if (!existsSync(CODEX_CONFIG_PATH)) return null;
    raw = readFileSync(CODEX_CONFIG_PATH, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split('\n');
  let inTable = false;
  let multiline = null;
  for (const line of lines) {
    const startedInsideString = multiline !== null;
    multiline = scanTomlMultilineState(line, multiline);
    if (startedInsideString) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inTable = isOurCodexHeadersTable(trimmed);
      continue;
    }
    if (!inTable || trimmed === '' || trimmed.startsWith('#')) continue;
    const match = /^Authorization\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(trimmed);
    if (match) return match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return null;
}

/**
 * Quote a value as a TOML basic string, escaping backslashes and quotes so the
 * value cannot terminate its own string and inject adjacent keys.
 *
 * KEEP IN SYNC with `tomlString` in `src/providers/codex.ts`. Two copies for
 * the usual reason - this file may import nothing outside Node's built-ins - and
 * the escaping must round-trip through `readCodexAuthHeader` above, which undoes
 * exactly these two substitutions.
 */
function tomlQuote(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Replace the `Authorization` value inside `[mcp_servers.harbor.http_headers]` and touch
 * nothing else. Returns the new document, or null when that table or that key is absent.
 *
 * This is a one-key replacement, not a TOML writer, because `config.toml` is the user's file:
 * comments, plugin tables, trust entries and approval preferences under our own key prefix.
 * Reserialising drops comments and reorders tables. The table scan is identical to
 * `readCodexAuthHeader`'s, so this never writes to a table the reader would not read back.
 *
 * Keep in sync with `mergeMcpServer` in `src/providers/codex.ts`; `codex-heal-persist.test.ts`
 * runs both over the same input and asserts the documents match.
 */
export function setCodexAuthorization(content, headerValue) {
  const lines = content.split('\n');
  let inTable = false;
  let multiline = null;
  for (let i = 0; i < lines.length; i += 1) {
    const startedInsideString = multiline !== null;
    multiline = scanTomlMultilineState(lines[i] ?? '', multiline);
    if (startedInsideString) continue;
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed.startsWith('[')) {
      inTable = isOurCodexHeadersTable(trimmed);
      continue;
    }
    if (!inTable || trimmed === '' || trimmed.startsWith('#')) continue;
    if (!/^Authorization\s*=/.test(trimmed)) continue;
    lines[i] = `Authorization = ${tomlQuote(headerValue)}`;
    return lines.join('\n');
  }
  return null;
}

/**
 * The `provider` label the self-heal's re-mint carries.
 *
 * It is a closed enum on the backend (`generateTokenSchema` in
 * `lib/validations/mcp-setup.validation.ts`), not a free label, and a wrong value makes every
 * heal 400 and the hook go quietly inert. Unit tests mock `fetch`, which accepts any string,
 * so `heal-parity.test.ts` pins the value against the backend's enum instead.
 *
 * The precedence must match `readAuthHeader`: heal the credential we actually sent, or the
 * mint lands on the wrong connection row and the 401 repeats.
 */
export function resolveMintProvider(
  hasClaude = readClaudeAuthHeader() !== null,
  hasCodex = readCodexAuthHeader() !== null,
  hasCursor = readCursorAuthHeader() !== null,
  hasCopilot = readCopilotAuthHeader() !== null,
  hasGemini = readGeminiAuthHeader() !== null,
  hasOpenCode = readOpenCodeAuthHeader() !== null,
  hasAntigravity = readAntigravityAuthHeader() !== null
) {
  if (hasClaude) return 'claude_code';
  if (hasCodex) return 'codex';
  if (hasCursor) return 'cursor';
  // Last, the place `readActiveCredential` gives each in the plain order.
  if (hasCopilot) return 'copilot';
  if (hasGemini) return 'gemini_cli';
  if (hasOpenCode) return 'opencode';
  if (hasAntigravity) return 'antigravity';
  // No config is readable (hand-edited, or mid-write). `claude_code` is
  // what `init` configures, so it is the honest guess rather than `other`.
  return 'claude_code';
}

/** A synced config file's JSON when it has the shape the hooks need, else null. */
function readSyncedFile(path) {
  const cfg = readJsonFile(path);
  return cfg && typeof cfg.apiBase === 'string' && Array.isArray(cfg.origins) ? cfg : null;
}

/** Copy a whole config to the last-good file when it differs. Best effort: a failure keeps the old copy. */
function keepLastGood(cfg) {
  try {
    const text = `${JSON.stringify(cfg, null, 2)}\n`;
    if (existsSync(LAST_GOOD_SYNCED_ORIGINS_PATH) && readFileSync(LAST_GOOD_SYNCED_ORIGINS_PATH, 'utf8') === text) return;
    writeAtomicSync(LAST_GOOD_SYNCED_ORIGINS_PATH, text);
  } catch {
    // The hook must never fail on its own bookkeeping.
  }
}

/**
 * `{ apiBase, origins, pause }` written by `harbor init` / `bind` / `on` / `off`. `apiBase`
 * already ends in `/v1`; `origins` is the normalized allowlist of the user's repos (the
 * engagement gate). A damaged or missing file falls back to the last one read whole
 * (`LAST_GOOD_SYNCED_ORIGINS_PATH`); null only when there is none, and then the hook no-ops.
 *
 * Also falls back to a legacy location, read-only: nothing writes it.
 */
export function readSyncedConfig() {
  let cfg = readSyncedFile(SYNCED_ORIGINS_PATH);
  if (cfg) keepLastGood(cfg);
  cfg ??= readSyncedFile(LAST_GOOD_SYNCED_ORIGINS_PATH);
  if (!cfg) return null;
  const apiBase = cfg.apiBase.replace(/\/+$/, '');
  const origins = new Set(
    cfg.origins.map((o) => normalizeOriginUrl(String(o))).filter(Boolean)
  );
    // `!== false`: an absent key means enforce, and only the literal `false` disarms. Being
    // wrong one way costs one unwanted refusal that names its own off switch; the other way
    // costs the work the rule existed to protect. A rule only blocks if a human set that
    // matcher to `block` in this workspace. `serialise()` in `state.ts` must keep an explicit
    // `false` through every rewrite, and `readToolGuard` there is the other reader, pinned by
    // `state.test.ts`; the two must not drift.
  return {
    apiBase,
    origins,
    pause: readPause(cfg),
    toolGuard: cfg.toolGuard !== false,
        // On by default; it lists only the rules an answer cites (`_receipt.mjs`).
        // `harbor off --receipt` writes the literal `false`, and `!== false` reads it as
        // `toolGuard` does. `state.ts`'s `readReceipt` is the other reader and must not drift.
    receipt: cfg.receipt !== false,
    // The Space work outside a repo goes to, for the lines a person reads; null
    // when unnamed. `state.ts`'s `readOutsideReposSpace` is the other reader.
    outsideReposSpace:
      typeof cfg.outsideReposSpace === 'string' && cfg.outsideReposSpace.trim() !== ''
        ? cfg.outsideReposSpace.trim()
        : null,
  };
}

/**
 * Re-pull the allowlist from the server and rewrite `synced-origins.json`.
 *
 * The allowlist is a local snapshot, so a repo bound elsewhere (another machine, the webapp) is
 * missing, and a miss makes `session-context.mjs` return silently. Only a miss pays: one GET per
 * unknown repo per {@link ORIGINS_REFRESH_INTERVAL_MS}, carrying the bearer and nothing else,
 * so the engagement gate is intact. A folder with no git remote pays too (the workspace's own switch).
 *
 * The stamp is written before the request, so a down server is not re-asked on every prompt.
 * Returns the refreshed origin Set, or null when nothing was learned (too soon, no
 * credential, server said no).
 */
export async function refreshSyncedOrigins() {
  try {
    const age = Date.now() - statSync(ORIGINS_REFRESH_STAMP_PATH).mtimeMs;
    if (age < ORIGINS_REFRESH_INTERVAL_MS) return null;
  } catch {
    // No stamp yet - first miss on this machine, so go and ask.
  }

  const auth = readUsableAuth();
  if (!auth || !authApiIsTrusted(auth)) return null;

  try {
    mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(ORIGINS_REFRESH_STAMP_PATH, '', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Unwritable state dir. Ask anyway this once; the next prompt will retry,
    // and a machine that cannot write here has larger problems than cadence.
  }

  const apiUrl = auth.apiUrl.replace(/\/+$/, '');
  const fetched = await getJsonRaw(
    `${apiUrl}/workspaces/${encodeURIComponent(auth.workspaceId)}/context/repo-bindings`,
    `Bearer ${auth.runnerToken}`
  );
  if (fetched?.status !== 200) return null;

  // The endpoint answers `{ success, data: [...] }`; tolerate a bare array too,
  // because a shape guess that throws here would block a prompt.
  const rows = Array.isArray(fetched.body?.data)
    ? fetched.body.data
    : Array.isArray(fetched.body)
      ? fetched.body
      : null;
  if (!rows) return null;

  const origins = [
    ...new Set(
      rows
        .map((row) => normalizeOriginUrl(String(row?.originUrl ?? '')))
        .filter(Boolean)
    ),
  ];
  // The Space work outside a repo goes to, named for the person's lines. The row
  // exists only while the setting is on.
  const outside = rows.find(
    (row) => normalizeOriginUrl(String(row?.originUrl ?? '')) === OUTSIDE_REPOS_ORIGIN
  );
  // `project` is the Space's name on a server from before 0.7.0.
  const outsideSpace = outside?.space ?? outside?.project;
  const outsideName =
    typeof outsideSpace?.name === 'string' ? outsideSpace.name.trim() : '';

    // An empty answer is written too. Someone with manage rights who turns off work outside a repo in a workspace
    // with no repos bound answers `[]`, and a file left holding the reserved key would keep the
    // tool and Stop hooks on. Read-modify-write under the lock every other writer takes, and
    // keep `pause`: it is local state, and dropping it would un-pause a repo the user muted.
  const release = tryLock(SYNCED_ORIGINS_PATH);
  if (!release) return new Set(origins);
  try {
    const current = readJsonFile(SYNCED_ORIGINS_PATH) ?? {};
    const body = { ...current, apiBase: current.apiBase ?? apiUrl, origins };
    if (outsideName !== '') body.outsideReposSpace = outsideName;
    else delete body.outsideReposSpace;
    writeAtomicSync(SYNCED_ORIGINS_PATH, `${JSON.stringify(body, null, 2)}\n`);
  } catch {
    // The set we return is good for THIS prompt whether or not it persisted.
  } finally {
    release();
  }
  return new Set(origins);
}

/**
 * The off-switch, as the CLI writes it.
 *
 * `{ global: 'off'|'capture'|null, repos: { <origin>: 'off'|'capture' } }`.
 * `off` stops BOTH arms; `capture` is the narrower "keep the context coming in,
 * record nothing". Absent, so everything on.
 *
 * Parsed defensively and never thrown from. This runs before every prompt,
 * and a hand-edited config must degrade to "on" rather than break the terminal.
 */
function readPause(cfg) {
  const out = { global: null, repos: {} };
  // Pre-`pause` files carried a single global `capture: false`. Honour it -
  // someone who turned capture off does not expect an update to turn it back on.
  if (cfg.capture === false) out.global = 'capture';
  const raw = cfg.pause;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (isPauseMode(raw.global)) out.global = raw.global;
  if (raw.repos && typeof raw.repos === 'object' && !Array.isArray(raw.repos)) {
    for (const [key, value] of Object.entries(raw.repos)) {
      if (isPauseMode(value)) out.repos[normalizeOriginUrl(String(key))] = value;
    }
  }
  return out;
}

/**
 * `'on'` is a real stored value, not the absence of one.
 *
 * Absence means "inherit", so a repo can only beat `harbor off --global` by
 * saying so explicitly. Without this, `harbor on` inside a globally paused
 * machine would write nothing and appear to do nothing.
 */
const isPauseMode = (value) =>
  value === 'off' || value === 'capture' || value === 'on';

/**
 * Resolve the two arms for one repo: `{ recall, capture }`.
 *
 * Repo beats global, deliberately - `harbor on` inside a repo has to be able to
 * un-pause a machine the user silenced with `--global`, or `--global` becomes a
 * mode you can only leave by editing JSON.
 *
 * KEEP IN SYNC with `packages/cli/src/state.ts` `resolveArms`. Two copies
 * because this file may not import anything outside Node's built-ins; a parity
 * test pins them.
 */
export function repoArms(config, originUrl) {
  const mode = config?.pause?.repos?.[originUrl] ?? config?.pause?.global ?? null;
  if (mode === 'off') return { recall: false, capture: false };
  if (mode === 'capture') return { recall: true, capture: false };
  return { recall: true, capture: true };
}
