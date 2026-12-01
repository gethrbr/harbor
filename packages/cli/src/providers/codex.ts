// `~/.codex/config.toml` + `~/.codex/hooks.json` - the MCP entry, the hook
// registrations, and the trust stamps without which the hooks never run.
//
// The Codex sibling of `./claude.ts`. `CODEX_HOME` is honoured, as in
// `hooks/_shared.mjs`; `src/__tests__/parity.test.ts` pins the two resolvers.
//
// Hooks live in `hooks.json` with PascalCase event keys (a `[hooks]` table in
// `config.toml` is silently ignored) and are untrusted until a `trusted_hash`
// is stamped into `config.toml`. `config.toml` is the user's file, so we edit it
// as text and splice only our own tables by header.

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { noteOriginalMode } from '../file-modes.js';
import { ensureConfigDir, readIfExists, updateFileLocked } from '../lock.js';
import {
  ConfigParseError,
  withConfigPath,
  type ConfigFault,
} from './config-fault.js';
import { isUnrunnableCommandEntry } from './hook-entry.js';

import {
  HOOK_CAPTURE_BASENAME,
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_COMPACT_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  windowsHookName,
  MCP_KEY,
  type HookPaths,
} from './claude.js';

/** Sentinel comment written above every table this module manages. */
const MANAGED_MARKER =
  '# --- harbor shared context (managed by the harbor CLI) ---';

const isManagedMarker = (line: string): boolean => line.trim() === MANAGED_MARKER;

// A new hook script must land here as well as in `mergeHooks`. This list is
// how uninstall and re-install recognise us: omit a script and `harbor off`
// leaves it behind while every re-install appends another copy.
const HOOK_BASENAMES: readonly string[] = [
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_CAPTURE_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  HOOK_COMPACT_BASENAME,
];

/**
 * Timeouts, in seconds. Identical to Claude's - the same four scripts run.
 */
const HOOK_CONTEXT_TIMEOUT_S = 8;
const HOOK_REPORT_TIMEOUT_S = 5;
const HOOK_CAPTURE_TIMEOUT_S = 10;
const HOOK_TOOLCONTEXT_TIMEOUT_S = 5;
/** The latch writes one small file and exits. See `providers/claude.ts`. */
const HOOK_COMPACT_TIMEOUT_S = 2;
/** Recall for a subagent is local and makes no request. See `providers/claude.ts`. */
const HOOK_SUBAGENT_TIMEOUT_S = 3;

/**
 * Codex event keys, PascalCase as the config parser requires.
 *
 * Codex has no `SessionEnd`, so the report and capture hooks both ride `Stop` as
 * separate groups, which Codex runs in order.
 *
 * Do not "correct" these to match `hooks/list`: it reports `eventName` in
 * camelCase and its `key` in snake_case, but camelCase config keys register no
 * hooks, with no warning. This is also why `isOurHookCommand` matches on the
 * command basename and never on `eventName`.
 */
const EVENT_USER_PROMPT_SUBMIT = 'UserPromptSubmit';
const EVENT_STOP = 'Stop';
// The pull side (see `hooks/session-toolcontext.mjs`). The PascalCase rule above
// applies: do not "correct" these into the camelCase that `hooks/list` echoes.
const EVENT_POST_TOOL_USE = 'PostToolUse';
const EVENT_PRE_TOOL_USE = 'PreToolUse';
/**
 * The compaction latch. The spelling is Codex's own, per `codex app-server
 * generate-json-schema` (`ManagedHooksRequirements`).
 *
 * `PostCompact`, never `PreCompact`: before the compaction the context is still
 * whole, and latching there would mark a session lost that is only about to be
 * summarised.
 */
const EVENT_POST_COMPACT = 'PostCompact';
/**
 * Recall for a subagent. PascalCase, per the rule above. The hook fires with
 * the parent's `session_id` plus `agent_id`, and its `additionalContext`
 * reaches the subagent.
 */
const EVENT_SUBAGENT_START = 'SubagentStart';
/**
 * Every event a complete Codex install registers.
 *
 * No `SessionEnd` among them: the report and the capture hook both ride `Stop`
 * here. Adding `SessionEnd` would need a new trust stamp on every install.
 * Exported so `doctor` asks this list how many are wired, rather than holding a
 * copy of the answer.
 */
export const MANAGED_HOOK_EVENTS: readonly string[] = [
  EVENT_USER_PROMPT_SUBMIT,
  EVENT_STOP,
  EVENT_POST_TOOL_USE,
  EVENT_PRE_TOOL_USE,
  EVENT_POST_COMPACT,
  EVENT_SUBAGENT_START,
];

const CODEX_HOOK_EVENTS = MANAGED_HOOK_EVENTS;

export interface CodexPaths {
  readonly codexDir: string;
  readonly configTomlPath: string;
  readonly hooksJsonPath: string;
}

/**
 * Where Codex reads its config.
 *
 * `CODEX_HOME` relocates the whole directory and Codex honours it, so we must
 * too - and so must the hook, which does (`hooks/_shared.mjs`). A writer that
 * ignores it installs into a directory nothing reads. `home` stays an argument
 * for tests; the env var wins over it for the same reason it wins for Codex.
 */
export function resolveCodexPaths(home: string = homedir()): CodexPaths {
  const fromEnv = process.env.CODEX_HOME;
  const codexDir =
    fromEnv !== undefined && fromEnv.trim() !== ''
      ? fromEnv
      : join(home, '.codex');
  return {
    codexDir,
    configTomlPath: join(codexDir, 'config.toml'),
    hooksJsonPath: join(codexDir, 'hooks.json'),
  };
}

// ─── TOML table surgery ────────────────────────────────────────────────

interface TomlTable {
  /** Dotted path segments, unquoted: `hooks.state."a.b"` → ["hooks","state","a.b"]. */
  readonly path: readonly string[];
  /** Index of the header line. */
  readonly startLine: number;
  /** Index one past the table's last line. */
  readonly endLine: number;
}

/**
 * Split a TOML header's dotted path into segments, honouring quoted segments
 * (which may themselves contain dots - our hook keys are absolute paths).
 */
function parseTomlHeaderPath(raw: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? '';
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '.') {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current.trim());
  return segments.filter((s) => s.length > 0);
}

/**
 * Advance the multi-line-string state across one line.
 *
 * A line-based scanner that ignores `"""` reads the inside of a string as
 * structure. A `config.toml` that documents an MCP setup inside a string would
 * make `hasMcpServer` answer "already installed", and `mergeMcpServer` would
 * edit the user's string instead of writing the real table.
 *
 * Returns the state at the end of the line: the open delimiter, or null.
 * Single-line strings are skipped so a `"""` inside one cannot open a block, and
 * a `#` outside any string ends the line.
 */
function scanMultilineState(line: string, state: '\"\"\"' | "'''" | null): '\"\"\"' | "'''" | null {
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
    if (line.startsWith('\"\"\"', i)) {
      open = '\"\"\"';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      open = "'''";
      i += 3;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (ch === '\"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < line.length) {
        // Only basic strings honour backslash escapes; literal ones do not.
        if (quote === '\"' && line[i] === '\\') {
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

/** Locate every table header in a TOML document, with its body's line span. */
function parseTomlTables(content: string): TomlTable[] {
  const lines = content.split('\n');
  const headers: { path: string[]; line: number }[] = [];
  let multiline: '\"\"\"' | "'''" | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    // A line that began inside a multi-line string is content, never a header,
    // decided before the state is advanced across this line.
    const startedInsideString = multiline !== null;
    multiline = scanMultilineState(raw, multiline);
    if (startedInsideString) continue;
    const trimmed = raw.trim();
    // `[[array.of.tables]]` and `[table]` alike - we only need the path.
    const match = /^\[\[?([^\]]*)\]\]?\s*(#.*)?$/.exec(trimmed);
    if (!match) continue;
    headers.push({ path: parseTomlHeaderPath(match[1] ?? ''), line: i });
  }
  return headers.map((h, idx) => ({
    path: h.path,
    startLine: h.line,
    endLine:
      idx + 1 < headers.length ? (headers[idx + 1]?.line ?? lines.length) : lines.length,
  }));
}

/**
 * Delete every table whose dotted path satisfies `match`, plus any contiguous
 * run of our own marker lines immediately above it (so the off-toggle leaves no
 * orphaned banner). Foreign comments are only removed when they sit inside a
 * removed table's body, which is the correct ownership boundary.
 */
function removeTomlTables(
  content: string,
  match: (path: readonly string[]) => boolean
): string {
  if (content.trim().length === 0) return content;
  const lines = content.split('\n');
  const doomed = new Set<number>();
  for (const table of parseTomlTables(content)) {
    if (!match(table.path)) continue;
    for (let i = table.startLine; i < table.endLine; i += 1) doomed.add(i);
    // Absorb our managed banner and any blank line above it.
    let above = table.startLine - 1;
    while (above >= 0 && isManagedMarker(lines[above] ?? '')) {
      doomed.add(above);
      above -= 1;
    }
    while (above >= 0 && (lines[above] ?? 'x').trim() === '' && doomed.has(above + 1)) {
      doomed.add(above);
      above -= 1;
    }
  }
  if (doomed.size === 0) return content;
  const kept = lines.filter((_, i) => !doomed.has(i));
  // Collapse the blank-line run our excision may have left behind.
  const collapsed: string[] = [];
  for (const line of kept) {
    const prev = collapsed.length > 0 ? (collapsed[collapsed.length - 1] ?? '') : null;
    if (line.trim() === '' && prev !== null && prev.trim() === '') continue;
    collapsed.push(line);
  }
  return `${collapsed.join('\n').replace(/\n+$/, '')}\n`;
}

/** Append managed tables to the end of a document, under a single banner. */
function appendTomlBlock(content: string, block: string): string {
  const base = content.trim().length === 0 ? '' : `${content.replace(/\n+$/, '')}\n`;
  return `${base}\n${MANAGED_MARKER}\n${block.replace(/\n+$/, '')}\n`;
}

/**
 * Quote a value as a TOML basic string, escaping backslashes and quotes so the
 * value cannot terminate its own string and inject adjacent keys.
 */
export function tomlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Read one TOML basic string back, undoing `tomlString`'s escaping. */
function unquoteTomlString(raw: string): string | null {
  const match = /^"((?:[^"\\]|\\.)*)"/.exec(raw.trim());
  if (!match) return null;
  return (match[1] ?? '').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

// ─── MCP entry ─────────────────────────────────────────────────────────

const MCP_ROOT_PATH: readonly string[] = ['mcp_servers', MCP_KEY];
const MCP_HEADERS_PATH: readonly string[] = ['mcp_servers', MCP_KEY, 'http_headers'];

const samePath = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((seg, i) => seg === b[i]);

/**
 * The two tables we author, as opposed to the whole `mcp_servers.harbor.*`
 * subtree, which we merely have a prefix in.
 *
 * A table under our key can hold the user's settings, for example
 * `[mcp_servers.harbor.tools.harbor_record_learning]` with
 * `approval_mode = "approve"`. Removing every table under the prefix would
 * delete that preference, so the unit of replacement is the key, not the table.
 */
const isOurAuthoredMcpTable = (path: readonly string[]): boolean =>
  samePath(path, MCP_ROOT_PATH) || samePath(path, MCP_HEADERS_PATH);

/**
 * Every table under a server key: `[mcp_servers.<key>]`, its `http_headers`,
 * and any `tools.*` the user added beneath it.
 *
 * This is the unit of removal. A key we rewrite keeps the user's `tools.*`
 * (`mergeMcpServer` edits in place), but a key we delete cannot: leaving
 * `[mcp_servers.<key>.tools.*]` behind gives a server table with no transport,
 * and Codex rejects the whole `config.toml` (`invalid transport`), loading no
 * hooks and no MCP servers.
 */
const isMcpSubtreeOf = (path: readonly string[], key: string): boolean =>
  path.length >= 2 && path[0] === 'mcp_servers' && path[1] === key;

/** Render a dotted table header, quoting only the segments that need it. */
const tomlHeader = (path: readonly string[]): string =>
  `[${path.map((s) => (/^[A-Za-z0-9_-]+$/.test(s) ? s : tomlString(s))).join('.')}]`;

/**
 * Set one key in one table, creating the table only if it is absent, and
 * touching no other line in the file.
 *
 * This is what replaces "delete the table and write a new one". Every key we did
 * not write - the user's `startup_timeout_sec`, a second header, a comment
 * between two entries - stays exactly where it was.
 */
function setTomlKey(
  content: string,
  tablePath: readonly string[],
  key: string,
  value: string
): string {
  const target = parseTomlTables(content).find((t) => samePath(t.path, tablePath));
  const line = `${key} = ${value}`;
  if (target === undefined) {
    return appendTomlBlock(content, `${tomlHeader(tablePath)}\n${line}`);
  }
  const lines = content.split('\n');
  const keyPattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  for (let i = target.startLine + 1; i < target.endLine; i += 1) {
    if (keyPattern.test(lines[i] ?? '')) {
      lines[i] = line;
      return lines.join('\n');
    }
  }
  // Absent from a table that exists: insert directly under its header.
  lines.splice(target.startLine + 1, 0, line);
  return lines.join('\n');
}

/**
 * Merge the MCP entry into a `config.toml` string.
 *
 * Idempotent, and idempotent at the KEY level: a re-configure rewrites `url` and
 * `Authorization` in place. All foreign tables, sub-tables, comments, ordering
 * and unknown keys survive byte-identical - including anything the user added
 * inside our own two tables.
 */
export function mergeMcpServer(existing: string, mcpUrl: string, token: string): string {
  const authHeader = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  const tables = parseTomlTables(existing);
  const hasAny = tables.some((t) => isOurAuthoredMcpTable(t.path));

  // Nothing of ours yet: one banner, one block, so a fresh file reads tidily.
  if (!hasAny) {
    const block = [
      tomlHeader(MCP_ROOT_PATH),
      `url = ${tomlString(mcpUrl)}`,
      '',
      tomlHeader(MCP_HEADERS_PATH),
      `Authorization = ${tomlString(authHeader)}`,
    ].join('\n');
    return appendTomlBlock(existing, block);
  }

  let out = setTomlKey(existing, MCP_ROOT_PATH, 'url', tomlString(mcpUrl));
  out = setTomlKey(out, MCP_HEADERS_PATH, 'Authorization', tomlString(authHeader));
  return out;
}

/**
 * Remove the MCP entry: the whole subtree under our key, including any
 * `[mcp_servers.harbor.tools.*]` the user added. Leaving those would give a
 * server table with no transport, which Codex rejects along with the entire
 * `config.toml` (see `isMcpSubtreeOf`). A re-configure keeps them, since
 * `mergeMcpServer` edits in place.
 */
export function removeMcpServer(existing: string): string {
  return removeTomlTables(existing, (path) => isMcpSubtreeOf(path, MCP_KEY));
}

/** True when a `config.toml` string already carries our MCP entry. */
export function hasMcpServer(existing: string): boolean {
  return parseTomlTables(existing).some((t) => samePath(t.path, MCP_ROOT_PATH));
}

/**
 * Read one key out of one known table, without a TOML parser.
 *
 * Deliberately the same narrow scan `hooks/_shared.mjs` does, and for the
 * same reason: the hook cannot import a parser, so if this file used a real one
 * the two could disagree about a file only one of them could read. Keeping the
 * reader identical means `doctor` sees exactly what the hook will see.
 */
function readTableKey(
  existing: string,
  tableHeaders: readonly string[],
  key: string
): string | null {
  if (existing.trim() === '') return null;
  let inTable = false;
  // Multi-line-string aware for the same reason `parseTomlTables` is: a
  // documented `[mcp_servers.harbor]` inside `"""..."""` otherwise makes this
  // read the user's PROSE as config - and this is the reader behind
  // `readInstalledToken`, so the value lifted out could be a bearer.
  let multiline: '\"\"\"' | "'''" | null = null;
  for (const line of existing.split('\n')) {
    const startedInsideString = multiline !== null;
    multiline = scanMultilineState(line, multiline);
    if (startedInsideString) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      // Reset on every header, not just ours: a sticky `true` would report a
      // neighbouring server's bearer as ours on a half-written file.
      inTable = tableHeaders.includes(trimmed);
      continue;
    }
    if (!inTable || trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    if (trimmed.slice(0, eq).trim() !== key) continue;
    return unquoteTomlString(trimmed.slice(eq + 1));
  }
  return null;
}

/** The bearer currently installed, or null. This is what the hooks read too. */
export function readInstalledToken(existing: string): string | null {
  const auth = readTableKey(
    existing,
    [
      `[mcp_servers.${MCP_KEY}.http_headers]`,
      `[mcp_servers."${MCP_KEY}".http_headers]`,
    ],
    'Authorization'
  );
  if (auth === null || auth.trim() === '') return null;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

/** The MCP URL currently installed, or null - `doctor` prints where it points. */
export function readInstalledMcpUrl(existing: string): string | null {
  return readTableKey(
    existing,
    [`[mcp_servers.${MCP_KEY}]`, `[mcp_servers."${MCP_KEY}"]`],
    'url'
  );
}

// ─── Plugins (`[plugins."<name>@<marketplace>"]`) ──────────────────────

/**
 * What `config.toml` says about the plugin called `pluginName`, under any
 * marketplace, or null when it names none. `codex plugin add` writes the table
 * with `enabled = true`; only an explicit `false` switches it off.
 */
export function readPluginSetting(
  existing: string,
  pluginName: string
): { readonly key: string; readonly enabled: boolean } | null {
  const lines = existing.split('\n');
  for (const table of parseTomlTables(existing)) {
    const key = table.path[1] ?? '';
    if (table.path.length !== 2 || table.path[0] !== 'plugins') continue;
    if (!key.startsWith(`${pluginName}@`)) continue;
    const off = lines
      .slice(table.startLine + 1, table.endLine)
      .some((line) => /^\s*enabled\s*=\s*false\s*(#.*)?$/.test(line));
    return { key, enabled: !off };
  }
  return null;
}

// ─── Hook trust stamps (`[hooks.state."<key>"]`) ───────────────────────

export interface CodexHookIdentity {
  readonly key: string;
  readonly currentHash: string;
}

const isTrustTable =
  (hooksJsonPath: string) =>
  (path: readonly string[]): boolean =>
    path.length === 3 &&
    path[0] === 'hooks' &&
    path[1] === 'state' &&
    (path[2] ?? '').startsWith(`${hooksJsonPath}:`);

/**
 * One hook's place in `hooks.json`, as Codex keys its trust.
 *
 * Codex keys trust by position: `<hooks.json>:<event>:<group>:<hook>`, with the
 * event in snake case. The hash is not positional: the same entry moved to
 * another group or index has the same `currentHash`. So a stamp follows its
 * hook by re-keying it, and the person's own trust survives a rewrite that
 * moves their hook.
 */
interface HookSlot {
  /** The key after `<hooks.json>:`, `user_prompt_submit:1:0`. */
  readonly tail: string;
  readonly event: string;
  readonly ours: boolean;
  /** The entry as written, which is how a hook is found again after a rewrite. */
  readonly entry: string;
  /** The group's `matcher`, which is part of the hook's trust hash (`codexHookHash`). */
  readonly matcher: unknown;
}

/** `UserPromptSubmit` → `user_prompt_submit`, Codex's spelling inside a trust key. */
function trustKeyEvent(event: string): string {
  return event.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/**
 * Every hook in a `hooks.json` string, in file order. Only PascalCase event keys: Codex
 * registers nothing under any other spelling (this file's header), so such a key holds no
 * hook a stamp could be for. An unreadable file has none.
 */
function hookSlots(hooksJson: string): HookSlot[] {
  if (hooksJson.trim() === '') return [];
  let root: unknown;
  try {
    root = JSON.parse(hooksJson);
  } catch {
    return [];
  }
  const hooks = (root as Record<string, unknown> | null)?.hooks;
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) return [];
  const slots: HookSlot[] = [];
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!/^[A-Z]/.test(event) || !Array.isArray(groups)) continue;
    groups.forEach((group: unknown, g) => {
      const inner = (group as Record<string, unknown> | null)?.hooks;
      if (!Array.isArray(inner)) return;
      inner.forEach((hook: unknown, h) => {
        slots.push({
          tail: `${trustKeyEvent(event)}:${g}:${h}`,
          event,
          ours: isOurHookCommand((hook as Record<string, unknown> | null)?.command),
          entry: JSON.stringify(hook),
          matcher: (group as Record<string, unknown>).matcher,
        });
      });
    });
  }
  return slots;
}

/**
 * Each hook's old tail → its new one, for every hook a rewrite kept unchanged: same event,
 * same entry, matched in file order so two identical entries keep theirs.
 */
function movedSlots(before: string, after: string): Map<string, string> {
  const now = hookSlots(after);
  const taken = new Set<number>();
  const moved = new Map<string, string>();
  for (const slot of hookSlots(before)) {
    const at = now.findIndex(
      (s, i) => !taken.has(i) && s.event === slot.event && s.entry === slot.entry
    );
    if (at === -1) continue;
    taken.add(at);
    moved.set(slot.tail, now[at]!.tail);
  }
  return moved;
}

/**
 * The keys of Harbor's own hooks in `hooksJson`, or `null` when every stamp keyed to
 * `hooksJsonPath` is Harbor's: the plugin's own hooks file, which holds nobody else's.
 */
function harborTrustKeys(hooksJsonPath: string, hooksJson: string | null): Set<string> | null {
  if (hooksJson === null) return null;
  return new Set(
    hookSlots(hooksJson)
      .filter((slot) => slot.ours)
      .map((slot) => `${hooksJsonPath}:${slot.tail}`)
  );
}

/**
 * Replace our `[hooks.state.…]` trust stamps with the supplied identities.
 * Stamps keyed to a different hooks.json (another tool's, or a stale install
 * path) are left alone: we only own keys prefixed with our own file path.
 *
 * Within that file, only the stamps at Harbor's own hooks (`hooksJson`) are
 * replaced, because the person's hooks live in the same `~/.codex/hooks.json`
 * and dropping their stamps would untrust them. `null` is the plugin's file,
 * which is Harbor's alone.
 */
export function mergeHookTrust(
  existing: string,
  hooksJsonPath: string,
  identities: readonly CodexHookIdentity[],
  hooksJson: string | null = null
): string {
  const harbor = harborTrustKeys(hooksJsonPath, hooksJson);
  const replaced = new Set(identities.map((id) => id.key));
  const stripped = removeTomlTables(
    existing,
    (path) =>
      isTrustTable(hooksJsonPath)(path) &&
      (harbor === null || harbor.has(path[2]!) || replaced.has(path[2]!))
  );
  if (identities.length === 0) return stripped;
  const block = identities
    .map(
      (id) =>
        `[hooks.state.${tomlString(id.key)}]\ntrusted_hash = ${tomlString(id.currentHash)}`
    )
    .join('\n\n');
  return appendTomlBlock(stripped, block);
}

/**
 * The stamps keyed to `hooksJsonPath` after Harbor rewrote `hooks.json` from
 * `before` to `after`, which both `installHooks` and `uninstallHooks` do.
 *
 *   - A hook the rewrite kept, the person's or Harbor's, keeps its stamp under
 *     its new key (`movedSlots`), since removing or re-adding our groups moves
 *     the hooks after them.
 *   - Harbor's own stamp goes when its hook is gone or changed: the off-toggle
 *     removes it, and `stampAndVerify` stamps the new entry.
 *   - Any other stamp stays, unless the rewrite put a different hook at its
 *     key, which it would otherwise mark modified.
 */
export function carryHookTrust(
  existing: string,
  hooksJsonPath: string,
  before: string,
  after: string
): string {
  const prefix = `${hooksJsonPath}:`;
  const moved = movedSlots(before, after);
  const harborWas = new Set(hookSlots(before).filter((s) => s.ours).map((s) => s.tail));
  const heldNow = new Set(hookSlots(after).map((s) => s.tail));
  const tailOf = (path: readonly string[]): string => (path[2] ?? '').slice(prefix.length);
  const kept = removeTomlTables(existing, (path) => {
    if (!isTrustTable(hooksJsonPath)(path)) return false;
    const tail = tailOf(path);
    if (moved.has(tail)) return false;
    return harborWas.has(tail) || heldNow.has(tail);
  });
  const lines = kept.split('\n');
  for (const table of parseTomlTables(kept)) {
    if (!isTrustTable(hooksJsonPath)(table.path)) continue;
    const to = moved.get(tailOf(table.path));
    if (to === undefined || to === tailOf(table.path)) continue;
    lines[table.startLine] = `[hooks.state.${tomlString(`${prefix}${to}`)}]`;
  }
  return lines.join('\n');
}

/**
 * How many of our hooks carry a trust stamp keyed to this hooks.json.
 *
 * The `trusted_hash` key is what counts, never the table header: a hand edit
 * can leave a headed table with no hash, and counting headers would report
 * trusted hooks while Codex runs none. With `hooksJson`, only the stamps at
 * Harbor's own hooks count, since a hook the person trusted in the same file is
 * theirs.
 */
export function countHookTrustStamps(
  existing: string,
  hooksJsonPath: string,
  hooksJson: string | null = null
): number {
  const lines = existing.split('\n');
  const harbor = harborTrustKeys(hooksJsonPath, hooksJson);
  return parseTomlTables(existing)
    .filter((t) => isTrustTable(hooksJsonPath)(t.path))
    .filter((t) => harbor === null || harbor.has(t.path[2]!))
    .filter((t) =>
      lines
        .slice(t.startLine + 1, t.endLine)
        .some((line) => /^\s*trusted_hash\s*=/.test(line))
    ).length;
}

/** JSON with every object's keys sorted, as Codex serializes before hashing. */
function sortedJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v === null || typeof v !== 'object') return v;
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, sort(obj[k])])
    );
  };
  return JSON.stringify(sort(value));
}

/** The events whose hooks may carry `additionalContextLimit` into the hash. */
const CONTEXT_LIMIT_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'SessionStart',
  'UserPromptSubmit',
  'SubagentStart',
]);

/** Codex's default `additionalContextLimit`, which it leaves out of the hash. */
const DEFAULT_CONTEXT_LIMIT = 2500;

/**
 * The `trusted_hash` Codex expects for one command hook, recomputed locally, or
 * null when the entry is one this cannot vouch for.
 *
 * It repeats Codex's computation so `doctor` can tell trusted from `modified`
 * without spawning it: sha256 (`sha256:` prefixed) of the normalized
 * declaration `{event_name, matcher, hooks: [handler]}` as sorted-key JSON.
 * Pinned against `hooks/list` in `codex-trust-tally.test.ts`. A group with a
 * `matcher` returns null: Codex rewrites it per event before hashing.
 */
export function codexHookHash(
  event: string,
  matcher: unknown,
  handler: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (matcher !== undefined && matcher !== null) return null;
  if (handler.type !== 'command' || typeof handler.command !== 'string') return null;
  // SessionEnd clamps its timeout differently, and `init` registers no SessionEnd hook.
  if (event === 'SessionEnd') return null;
  const command =
    platform === 'win32' && typeof handler.commandWindows === 'string'
      ? handler.commandWindows
      : handler.command;
  const timeout = typeof handler.timeout === 'number' ? Math.max(1, handler.timeout) : 600;
  const normalized: Record<string, unknown> = {
    type: 'command',
    command,
    timeout,
    async: handler.async === true,
  };
  if (typeof handler.statusMessage === 'string') normalized.statusMessage = handler.statusMessage;
  const limit = handler.additionalContextLimit;
  if (CONTEXT_LIMIT_EVENTS.has(event) && typeof limit === 'number' && limit !== DEFAULT_CONTEXT_LIMIT) {
    normalized.additionalContextLimit = limit;
  }
  const identity = { event_name: trustKeyEvent(event), hooks: [normalized] };
  return `sha256:${createHash('sha256').update(sortedJson(identity)).digest('hex')}`;
}

/**
 * One of our hooks as Codex keys it, with the hash it should be trusted under.
 * `currentHash` is '' when `codexHookHash` cannot vouch for the entry.
 */
export interface OurCodexHook extends CodexHookIdentity {
  /** The key's `<event>:<group>:<handler>` tail, the same under any path spelling. */
  readonly position: string;
}

/**
 * Every hook of ours in `hooks.json`, keyed where Codex keys it.
 *
 * Position is identity in Codex's trust table, which is why this walks the
 * file instead of counting stamps: delete a hook the user wrote ABOVE ours and
 * ours moves from `stop:1:0` to `stop:0:0`, where the stamp waiting is the
 * user's. Codex then reports ours `modified` or `untrusted` and never runs it.
 */
export function ourCodexHooks(
  hooksJson: string,
  hooksJsonPath: string,
  platform: NodeJS.Platform = process.platform
): OurCodexHook[] {
  return hookSlots(hooksJson)
    .filter((slot) => slot.ours && CODEX_HOOK_EVENTS.includes(slot.event))
    .map((slot) => ({
      key: `${hooksJsonPath}:${slot.tail}`,
      position: slot.tail,
      currentHash:
        codexHookHash(
          slot.event,
          slot.matcher,
          JSON.parse(slot.entry) as Record<string, unknown>,
          platform
        ) ?? '',
    }));
}

/** Every `[hooks.state."<key>"]` stamp in config.toml that carries a hash. */
function readTrustStamps(config: string): Map<string, string> {
  const stamps = new Map<string, string>();
  const lines = config.split('\n');
  for (const table of parseTomlTables(config)) {
    const [first, second, key] = table.path;
    if (table.path.length !== 3 || first !== 'hooks' || second !== 'state' || key === undefined) {
      continue;
    }
    for (const line of lines.slice(table.startLine + 1, table.endLine)) {
      const match = /^\s*trusted_hash\s*=(.*)$/.exec(line);
      const hash = match ? unquoteTomlString(match[1] ?? '') : null;
      if (hash !== null) stamps.set(key, hash);
    }
  }
  return stamps;
}

/** The spellings Codex may key a hooks.json under: as written, and through `realpath`. */
export function trustKeySources(hooksJsonPath: string): readonly string[] {
  let real: string;
  try {
    real = realpathSync(hooksJsonPath);
  } catch {
    real = resolve(hooksJsonPath);
  }
  return real === hooksJsonPath ? [hooksJsonPath] : [hooksJsonPath, real];
}

export interface CodexTrustTally {
  /** Our hooks registered in hooks.json. */
  readonly hooks: number;
  /** Stamped at their current key with the hash Codex will compute. */
  readonly trusted: number;
  /** Stamped at their current key with another hash: Codex says `modified`. */
  readonly changed: number;
  /** No stamp at their current key: Codex says `untrusted`. */
  readonly untrusted: number;
}

/**
 * What Codex will say about each of our hooks, read without spawning it.
 *
 * `countHookTrustStamps` counts stamps under our file, which can say "trusted"
 * while Codex reports a hook `untrusted` or `modified`. A stamp counts here
 * only at the hook's current key, with the hash Codex would compute for it now.
 */
export function tallyHookTrust(
  config: string,
  hooksJson: string,
  hooksJsonPath: string,
  platform: NodeJS.Platform = process.platform
): CodexTrustTally {
  const stamps = readTrustStamps(config);
  const sources = trustKeySources(hooksJsonPath);
  let trusted = 0;
  let changed = 0;
  let untrusted = 0;
  const ours = ourCodexHooks(hooksJson, hooksJsonPath, platform);
  for (const hook of ours) {
    const stamp = sources
      .map((source) => stamps.get(`${source}:${hook.position}`))
      .find((s) => s !== undefined);
    if (stamp === undefined) untrusted += 1;
    // An entry `codexHookHash` cannot model is judged on its key alone.
    else if (hook.currentHash === '' || stamp === hook.currentHash) trusted += 1;
    else changed += 1;
  }
  return { hooks: ours.length, trusted, changed, untrusted };
}

/**
 * `5 of 7 hooks trusted; Codex skips the rest (1 changed since it was trusted, 1 not trusted)`.
 * One sentence for `doctor` and `status`, so they cannot describe one state two ways.
 */
export function describeTrustTally(trust: CodexTrustTally): string {
  const why = [
    ...(trust.changed > 0
      ? [`${trust.changed} changed since ${trust.changed === 1 ? 'it was' : 'they were'} trusted`]
      : []),
    ...(trust.untrusted > 0 ? [`${trust.untrusted} not trusted`] : []),
  ];
  return `${trust.trusted} of ${trust.hooks} hooks trusted; Codex skips the rest (${why.join(', ')})`;
}

/**
 * The same reading when Codex could not be asked to confirm it, so it is said as
 * Harbor's reading and not as Codex's verdict: `5 of 7 hooks trusted by Harbor's
 * reading (2 changed since they were trusted); Codex could not confirm: <reason>`.
 */
export function describeUnconfirmedTrust(trust: CodexTrustTally, reason: string): string {
  const why = [
    ...(trust.changed > 0
      ? [`${trust.changed} changed since ${trust.changed === 1 ? 'it was' : 'they were'} trusted`]
      : []),
    ...(trust.untrusted > 0 ? [`${trust.untrusted} not trusted`] : []),
  ];
  return (
    `${trust.trusted} of ${trust.hooks} hooks trusted by Harbor's reading (${why.join(', ')}); ` +
    `Codex could not confirm: ${reason}`
  );
}

// ─── hooks.json ────────────────────────────────────────────────────────

/**
 * Identity test for "a hook we installed", by script basename.
 *
 * Not a path-equality check: Codex reports paths through `realpath`, so under a
 * symlinked home the string we wrote and the string Codex echoes back differ.
 * Basename identity is immune to that, and is the rule the Claude installer
 * uses.
 */
export function isOurHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  // The Windows twin too: `hooks/list` may report the command Codex runs there.
  return HOOK_BASENAMES.some(
    (base) => command.endsWith(base) || command.endsWith(windowsHookName(base))
  );
}

/** Drop our hook groups from one event's array, preserving foreign entries. */
function stripOurHooks(event: unknown): unknown[] {
  if (!Array.isArray(event)) return [];
  const kept: unknown[] = [];
  for (const group of event) {
    if (group === null || typeof group !== 'object' || Array.isArray(group)) {
      kept.push(group);
      continue;
    }
    const inner = (group as Record<string, unknown>).hooks;
    if (!Array.isArray(inner)) {
      kept.push(group);
      continue;
    }
    const keptInner = inner.filter((h) => {
      if (h === null || typeof h !== 'object' || Array.isArray(h)) return true;
      // A dead entry goes too - see `hook-entry.ts`. It matters more here than
      // on the Claude side: Codex rejects the whole file over one of these.
      if (isUnrunnableCommandEntry(h)) return false;
      return !isOurHookCommand((h as Record<string, unknown>).command);
    });
    if (keptInner.length === 0) continue;
    kept.push({ ...(group as Record<string, unknown>), hooks: keptInner });
  }
  return kept;
}

function commandHookGroup(
  command: string,
  timeoutSeconds: number,
  platform: NodeJS.Platform,
  statusMessage?: string
): unknown {
  const hook: Record<string, unknown> = {
    type: 'command',
    command,
    timeout: timeoutSeconds,
  };
  // Codex runs `commandWindows` instead of `command` on Windows. See `windowsHookName`
  // for why the `.mjs` name cannot run there.
  if (platform === 'win32') hook.commandWindows = windowsHookName(command);
  if (statusMessage !== undefined) hook.statusMessage = statusMessage;
  return { hooks: [hook] };
}

/**
 * Merge our hook block into an existing `hooks.json` string.
 *
 * Contract mirrors `claude.mergeHooks`: empty input starts from `{}`; a
 * non-object root or non-object `hooks` throws; the merge is idempotent; foreign
 * hooks on the same events are preserved.
 *
 * Event keys are PascalCase - camelCase registers zero hooks, silently.
 */
/**
 * The one place `hooks.json` becomes an object.
 *
 * Throws `ConfigParseError`, not `Error`. The file-level operations
 * turn it into one that names the full path and says what to do - a Codex user
 * with a truncated `hooks.json` was told `Failed to parse hooks.json` and left
 * to find it. The message text is unchanged. `config-fault.ts`.
 */
function parseHooksRoot(existing: string): Record<string, unknown> {
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch (err) {
    throw new ConfigParseError('hooks.json', `Failed to parse hooks.json: ${(err as Error).message}`);
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new ConfigParseError('hooks.json', 'hooks.json root is not an object');
  }
  return root as Record<string, unknown>;
}

/** The `description` `mergeHooks` gives a hooks.json that had none. */
const HOOKS_DESCRIPTION = 'harbor shared-context hooks (Harbor knowledge for bare Codex)';

export function mergeHooks(
  existing: string,
  paths: HookPaths,
  platform: NodeJS.Platform = process.platform
): string {
  const rootObj =
    existing.trim().length === 0 ? ({} as Record<string, unknown>) : parseHooksRoot(existing);
  // Ours only where the file had none: a description the user wrote is theirs.
  if (rootObj.description === undefined) rootObj.description = HOOKS_DESCRIPTION;

  let hooks = rootObj.hooks;
  if (hooks === undefined) {
    hooks = {};
    rootObj.hooks = hooks;
  }
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error('hooks.json `hooks` is not an object');
  }
  const hooksObj = hooks as Record<string, unknown>;

  hooksObj[EVENT_USER_PROMPT_SUBMIT] = [
    ...stripOurHooks(hooksObj[EVENT_USER_PROMPT_SUBMIT]),
    commandHookGroup(
      paths.contextHookPath,
      HOOK_CONTEXT_TIMEOUT_S,
      platform,
      'Loading Harbor context'
    ),
  ];
  hooksObj[EVENT_STOP] = [
    ...stripOurHooks(hooksObj[EVENT_STOP]),
    commandHookGroup(paths.reportHookPath, HOOK_REPORT_TIMEOUT_S, platform),
    commandHookGroup(paths.captureHookPath, HOOK_CAPTURE_TIMEOUT_S, platform),
  ];
  // No `matcher` here, unlike the Claude arm: Codex's hook groups do not
  // carry one, so the script is spawned for every tool call and does its own
  // `tool_name` check. That check is the first thing it does and costs no
  // network, so the difference is a process spawn - acceptable, and the reason
  // the hook re-validates `tool_name` rather than trusting the registration.
  hooksObj[EVENT_POST_TOOL_USE] = [
    ...stripOurHooks(hooksObj[EVENT_POST_TOOL_USE]),
    commandHookGroup(paths.toolContextHookPath, HOOK_TOOLCONTEXT_TIMEOUT_S, platform),
  ];
  hooksObj[EVENT_PRE_TOOL_USE] = [
    ...stripOurHooks(hooksObj[EVENT_PRE_TOOL_USE]),
    commandHookGroup(paths.toolContextHookPath, HOOK_TOOLCONTEXT_TIMEOUT_S, platform),
  ];
  // Codex cannot be repaired by the transcript detector (its transcript is not
  // the format that probe reads), so this event is the only compaction signal
  // that reaches us here.
  hooksObj[EVENT_POST_COMPACT] = [
    ...stripOurHooks(hooksObj[EVENT_POST_COMPACT]),
    commandHookGroup(paths.compactHookPath, HOOK_COMPACT_TIMEOUT_S, platform),
  ];
  // The recall script's subagent branch (`hooks/_subagent.mjs`). Trust is
  // stamped like every other group: `stampAndVerify` stamps whatever of ours
  // `hooks/list` reports.
  hooksObj[EVENT_SUBAGENT_START] = [
    ...stripOurHooks(hooksObj[EVENT_SUBAGENT_START]),
    commandHookGroup(paths.contextHookPath, HOOK_SUBAGENT_TIMEOUT_S, platform),
  ];

  return `${JSON.stringify(rootObj, null, 2)}\n`;
}

/**
 * Strip our hook entries, preserving foreign hooks. Deletes an event key left
 * empty, and the whole `hooks` object when it ends up empty, so the off-toggle
 * leaves no cruft.
 */
export function removeHooks(existing: string): string {
  if (existing.trim() === '') return existing;
  const root = parseHooksRoot(existing);
  const rootObj = root;
  const hooks = rootObj.hooks;
  if (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)) {
    const hooksObj = hooks as Record<string, unknown>;
    for (const event of CODEX_HOOK_EVENTS) {
      if (!(event in hooksObj)) continue;
      const stripped = stripOurHooks(hooksObj[event]);
      if (stripped.length === 0) delete hooksObj[event];
      else hooksObj[event] = stripped;
    }
    if (Object.keys(hooksObj).length === 0) delete rootObj.hooks;
  }
  // Ours goes whether or not the user's hooks stay, so a leftover does not tell
  // a reader that Harbor's hooks are still there.
  if (rootObj.description === HOOKS_DESCRIPTION) delete rootObj.description;
  return `${JSON.stringify(rootObj, null, 2)}\n`;
}

export interface InstalledHooks {
  /** ANY of ours is live - see the Claude twin for why this is not *complete*. */
  readonly installed: boolean;
  /** Absolute command paths found, so `doctor` can report a stale one. */
  readonly commands: readonly string[];
  /** Which of `MANAGED_HOOK_EVENTS` carry one of our commands. */
  readonly events: readonly string[];
}

export function readInstalledHooks(existing: string): InstalledHooks {
  const commands: string[] = [];
  const events: string[] = [];
  const empty = { installed: false, commands, events };
  if (existing.trim() === '') return empty;
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch {
    return empty;
  }
  const hooks = (root as Record<string, unknown> | null)?.hooks;
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    return empty;
  }
  for (const event of CODEX_HOOK_EVENTS) {
    const groups = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(groups)) continue;
    const before = commands.length;
    for (const group of groups) {
      if (group === null || typeof group !== 'object') continue;
      const inner = (group as Record<string, unknown>).hooks;
      if (!Array.isArray(inner)) continue;
      for (const h of inner) {
        if (h === null || typeof h !== 'object') continue;
        const command = (h as Record<string, unknown>).command;
        if (isOurHookCommand(command)) commands.push(String(command));
      }
    }
    if (commands.length > before) events.push(event);
  }
  return { installed: commands.length > 0, commands, events };
}

/** True when a `hooks.json` string already carries one of our hook entries. */
export function hasHooks(existing: string): boolean {
  return readInstalledHooks(existing).installed;
}

// ─── File-level operations ─────────────────────────────────────────────

const ensureCodexDir = ensureConfigDir;

/** `updateFileLocked`, with the path attached. See `claude.ts`'s twin. */
async function updateCodexFile(
  path: string,
  transform: (existing: string) => string
): Promise<void> {
  try {
    // Before the write lands it at 0600, so `uninstall` can put it back.
    await noteOriginalMode(path);
    await updateFileLocked(path, transform);
  } catch (err) {
    throw withConfigPath(path, err);
  }
}

/** Read both files once so several `doctor` checks share one I/O. */
export async function readCodexConfig(home?: string): Promise<string> {
  return readIfExists(resolveCodexPaths(home).configTomlPath);
}

export async function readCodexHooksJson(home?: string): Promise<string> {
  return readIfExists(resolveCodexPaths(home).hooksJsonPath);
}

/**
 * Can `init` write Codex's files, before it tries?
 *
 * `config.toml` is not checked: this module never parses it (it splices table
 * ranges by header), so there is no shape it can refuse. Whether Codex itself
 * refuses the result is answered by `codexConfigFaults` in `./codex-trust.js`,
 * which needs the binary.
 */
export async function configFaults(home?: string): Promise<readonly ConfigFault[]> {
  const path = resolveCodexPaths(home).hooksJsonPath;
  const existing = await readIfExists(path).catch((err: unknown) => {
    throw withConfigPath(path, err);
  });
  if (existing.trim().length === 0) return [];
  try {
    parseHooksRoot(existing);
    return [];
  } catch (err) {
    return [{ path, detail: (err as Error).message }];
  }
}

export async function installMcpServer(opts: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly home?: string;
}): Promise<string> {
  const paths = resolveCodexPaths(opts.home);
  await ensureCodexDir(paths.codexDir);
  await updateCodexFile(paths.configTomlPath, (existing) =>
    mergeMcpServer(existing, opts.mcpUrl, opts.token)
  );
  return paths.configTomlPath;
}

export async function uninstallMcpServer(home?: string): Promise<string> {
  const paths = resolveCodexPaths(home);
  await updateCodexFile(paths.configTomlPath, (existing) => removeMcpServer(existing));
  return paths.configTomlPath;
}

/**
 * Both spellings a stamp keyed to our `hooks.json` may carry: ours, and the realpath
 * Codex resolved, which differs under a symlinked home.
 */
async function trustKeyPrefixes(hooksJsonPath: string): Promise<string[]> {
  const { realpath } = await import('node:fs/promises');
  const real = await realpath(hooksJsonPath).catch(() => hooksJsonPath);
  return real === hooksJsonPath ? [hooksJsonPath] : [hooksJsonPath, real];
}

/**
 * Rewrite `hooks.json`, then move every trust stamp with the hook it is for
 * (`carryHookTrust`), under both spellings of its key.
 */
async function rewriteHooksJson(
  paths: CodexPaths,
  transform: (existing: string) => string
): Promise<void> {
  let before = '';
  let after = '';
  await updateCodexFile(paths.hooksJsonPath, (existing) => {
    before = existing;
    after = transform(existing);
    return after;
  });
  if (after === before) return;
  const prefixes = await trustKeyPrefixes(paths.hooksJsonPath);
  await updateCodexFile(paths.configTomlPath, (existing) =>
    prefixes.reduce((out, prefix) => carryHookTrust(out, prefix, before, after), existing)
  );
}

/**
 * Write the hook registrations. Does not stamp trust: that needs Codex's own
 * hashes and lives in `./codex-trust.js`, so this half stays pure I/O and is
 * testable without a `codex` binary. It does move the stamps a rewrite moves
 * (`carryHookTrust`), so the person's trusted hook keeps running.
 */
export async function installHooks(paths: HookPaths, home?: string): Promise<string> {
  const codex = resolveCodexPaths(home);
  await ensureCodexDir(codex.codexDir);
  await rewriteHooksJson(codex, (existing) => mergeHooks(existing, paths));
  return codex.hooksJsonPath;
}

/**
 * The off-toggle: strip the registrations AND their trust stamps, so a bare
 * `codex` reads neither. The MCP entry stays - mirrors Claude's split, where
 * uninstalling hooks does not sign you out of the tools.
 *
 * Stamps may be keyed by the realpath Codex resolved at install time, which
 * differs from ours under a symlinked home. Strip both spellings, or the
 * off-toggle leaves an orphaned trust entry behind. The person's own stamps
 * stay, re-keyed where removing our groups moved their hook.
 */
export async function uninstallHooks(home?: string): Promise<string> {
  const paths = resolveCodexPaths(home);
  await rewriteHooksJson(paths, (existing) => removeHooks(existing));
  return paths.hooksJsonPath;
}

/**
 * Write the trust stamps for the supplied hook identities into config.toml.
 *
 * Cross-process locked against the MCP writer - both mutate the same user-owned
 * file, and an unserialized read-modify-write would let one silently drop the
 * other. `hooksJsonPath` is the key prefix to treat as ours: pass the path Codex
 * REPORTS, not ours, because it resolves symlinks.
 *
 * When that prefix is our `hooks.json`, the file the person's own hooks share,
 * only the stamps at Harbor's hooks are replaced (`mergeHookTrust`). Any other
 * prefix is the plugin's hooks file, which is Harbor's alone.
 */
export async function stampHookTrust(opts: {
  readonly identities: readonly CodexHookIdentity[];
  readonly hooksJsonPath?: string;
  readonly home?: string;
}): Promise<void> {
  const paths = resolveCodexPaths(opts.home);
  const keyPrefix = opts.hooksJsonPath ?? paths.hooksJsonPath;
  const shared = (await trustKeyPrefixes(paths.hooksJsonPath)).includes(keyPrefix);
  const hooksJson = shared ? await readIfExists(paths.hooksJsonPath) : null;
  await updateCodexFile(paths.configTomlPath, (existing) =>
    mergeHookTrust(existing, keyPrefix, opts.identities, hooksJson)
  );
}
