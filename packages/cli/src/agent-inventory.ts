// Which MCP servers each coding agent on this machine is set up with, read from
// their config files. `harbor scan` prints this and `harbor context` counts from
// it. What a server is comes from `hooks/_mcp-identity.mjs`, shared with the
// approved-servers hook, because the key is whatever the person typed.
//
// Reads only: no network call, no child process, nothing started. It never
// returns a secret: only a server's key, the host of a remote URL or the program
// and package of a local command, and a yes or no for "holds a credential".
//
// Every path derives from `options.home`, read at call time, never from
// `homedir()` at import. Codex's `[mcp_servers.<name>]` tables are read line by
// line, so there is no TOML parser.

// @ts-expect-error - a plain `.mjs` with no types, typed by `McpIdentityEngine` below.
// `../hooks/`: the package-root `hooks/` build output, from both `src/` and `dist/`, as
// `guardrail-sync.ts` imports `_guardrail-sync.mjs`. Kept on one line so the directive stays on
// the specifier.
// prettier-ignore
import * as untypedIdentity from '../hooks/_mcp-identity.mjs';

import { promises as fsp } from 'node:fs';
import { join, sep } from 'node:path';

import { resolveCodexPaths } from './providers/codex.js';
import { resolveCopilotPaths, vscodeUserDirs } from './providers/copilot.js';
import { resolveCursorPaths, stripJsonComments } from './providers/cursor.js';
import type { AgentId } from './providers/detect.js';
import { readInside } from './read-inside.js';

/** How a server is reached. `unknown` when the entry names neither a URL nor a command. */
export type McpTransport = 'remote' | 'local' | 'unknown';

/** Where a server is set: for every project, for one project, or in a repo's committed file. */
export type McpScope = 'user' | 'project' | 'repo';

export interface McpServerFound {
  readonly agent: AgentId;
  /** The server's name in the config. Chosen by whoever installed it. */
  readonly key: string;
  readonly transport: McpTransport;
  /**
   * What the server IS: the host of a remote URL (`mcp.linear.app`), or the program and
   * package of a local command (`npx @modelcontextprotocol/server-postgres`). `null` when
   * the entry does not say enough to tell.
   */
  readonly identity: string | null;
  /** The config file it was read from, absolute. */
  readonly sourcePath: string;
  readonly scope: McpScope;
  /** For a server set for one project in `~/.claude.json`: that project's directory. */
  readonly project: string | null;
  /** A token, header value or secret-looking `env` value is written in the config itself. */
  readonly holdsCredential: boolean;
  /** `false` when the config turns it off (`disabled: true`, Codex `enabled = false`). */
  readonly enabled: boolean;
}

export interface UnreadableFile {
  readonly path: string;
  /** What is wrong, in plain words: "it is not valid JSON (line 6)". */
  readonly cause: string;
}

export interface AgentInventory {
  readonly servers: readonly McpServerFound[];
  readonly unreadable: readonly UnreadableFile[];
}

export interface InventoryOptions {
  readonly home: string;
  /** The checkout to read committed configs from (`.mcp.json` and friends). `null` = none. */
  readonly repoPath: string | null;
  /** Overrides, so a test never depends on `CODEX_HOME` / `COPILOT_HOME` in its environment. */
  readonly codexDir?: string;
  readonly copilotDir?: string;
  readonly vscodeUserDirs?: readonly string[];
}

// ─── Reading ───────────────────────────────────────────────────────────

type ReadResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly cause: string }
  | { readonly kind: 'ok'; readonly text: string };

/** A repo's own MCP config file is never this big; a bigger one is not read. */
const MAX_REPO_CONFIG_BYTES = 1024 * 1024;

/**
 * A file inside a repo the person cloned, so the repo's author controls it: read only when
 * its real path stays inside the repo and it is a regular file under the size cap. A link to
 * `/dev/zero` would hang the read and a link out of the repo would read someone's private file.
 */
async function readRepoText(path: string, repoPath: string): Promise<ReadResult> {
  const found = await readInside(path, repoPath, { maxBytes: MAX_REPO_CONFIG_BYTES });
  switch (found.kind) {
    case 'ok':
      return { kind: 'ok', text: found.text };
    case 'outside':
      return { kind: 'unreadable', cause: 'it links outside the repo, so it was not read' };
    case 'not-a-file':
      return { kind: 'unreadable', cause: 'it is not a regular file, so it was not read' };
    case 'too-big':
      return { kind: 'unreadable', cause: 'it is over 1 MB, so it was not read' };
    case 'not-text':
      return { kind: 'unreadable', cause: 'it is not UTF-8 text, so it was not read' };
    case 'refused':
      return { kind: 'unreadable', cause: found.reason };
    case 'missing':
      return { kind: 'missing' };
  }
}

async function readText(path: string): Promise<ReadResult> {
  try {
    return { kind: 'ok', text: await fsp.readFile(path, 'utf8') };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    if (code === 'EACCES' || code === 'EPERM') return { kind: 'unreadable', cause: 'this user may not read it' };
    if (code === 'EISDIR') return { kind: 'unreadable', cause: 'it is a directory, not a file' };
    return { kind: 'unreadable', cause: `it could not be read (${code ?? 'unknown error'})` };
  }
}

/**
 * Drop the commas JSONC allows before a `}` or `]` (VS Code's `mcp.json` permits them).
 * String-aware, so a `,}` inside a value is left alone.
 */
function stripTrailingCommas(text: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '"') {
      const start = index;
      index += 1;
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
      index += 1;
      out += text.slice(start, index);
      continue;
    }
    if (ch === ',') {
      let ahead = index + 1;
      while (ahead < text.length && /\s/.test(text[ahead]!)) ahead += 1;
      if (text[ahead] === '}' || text[ahead] === ']') {
        index += 1;
        continue;
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

/** The line a `JSON.parse` error points at, when Node says where. */
function jsonErrorLine(text: string, error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const lineMatch = /line (\d+)/.exec(message);
  if (lineMatch) return ` (line ${lineMatch[1]})`;
  const position = /position (\d+)/.exec(message);
  if (!position) return '';
  const line = text.slice(0, Number(position[1])).split('\n').length;
  return ` (line ${line})`;
}

type ParsedJson =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly cause: string }
  | { readonly kind: 'ok'; readonly root: Record<string, unknown> };

/** `repoPath` set means the file sits in that repo and is read through `readRepoText`. */
async function readJsonObject(path: string, jsonc: boolean, repoPath: string | null = null): Promise<ParsedJson> {
  const read = repoPath === null ? await readText(path) : await readRepoText(path, repoPath);
  if (read.kind !== 'ok') return read;
  const text = jsonc ? stripTrailingCommas(stripJsonComments(read.text).text) : read.text;
  if (text.trim() === '') return { kind: 'missing' };
  try {
    const root: unknown = JSON.parse(text);
    if (!isRecord(root)) return { kind: 'unreadable', cause: 'it is valid JSON but not an object' };
    return { kind: 'ok', root };
  } catch (error: unknown) {
    return { kind: 'unreadable', cause: `it is not valid JSON${jsonErrorLine(text, error)}` };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ─── What a server is ──────────────────────────────────────────────────
// The identity rules live in `hooks/_mcp-identity.mjs`, shared with Harbor Guard rule B, so
// the scan and the hook name a server the same way. Typed by `McpIdentityEngine` below.

/** The shared identity module's surface, as this file uses it. */
interface McpIdentityEngine {
  readonly UNREADABLE_URL: string;
  readonly SECRET_NAME: RegExp;
  readonly TOKEN_SHAPE: RegExp;
  safeSpec(spec: string): string | null;
  localIdentity(command: string, args: readonly string[]): string | null;
  remoteIdentity(url: string): string | null;
  parseCodexEntries(toml: string): CodexEntry[];
}

/** One `[mcp_servers.<name>]` server as `parseCodexEntries` returns it, values raw. */
export interface CodexEntry {
  readonly key: string;
  readonly url: string | null;
  readonly command: string | null;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly bearerToken: string | null;
  readonly enabled: boolean;
}

const identityEngine = untypedIdentity as McpIdentityEngine;

/** A package, image or script argument made safe to print, or `null` when it cannot be. */
export const safeSpec = (spec: string): string | null => identityEngine.safeSpec(spec);
/** The program and the package of a local command; never any other argument. */
export const localIdentity = (command: string, args: readonly string[]): string | null =>
  identityEngine.localIdentity(command, args);
/** The host of a remote server's URL, lower case, port kept. `null` when it is not a URL. */
export const remoteIdentity = (url: string): string | null => identityEngine.remoteIdentity(url);

// ─── Does the config hold a credential ─────────────────────────────────

/** A name that says its value is a secret. */
/** The name of a server whose URL is there but does not parse: never approvable. */
export const UNREADABLE_URL = identityEngine.UNREADABLE_URL;
const SECRET_NAME = identityEngine.SECRET_NAME;
/** Prefixes of well-known token formats, for a secret passed as a bare argument. */
const TOKEN_SHAPE = identityEngine.TOKEN_SHAPE;
/** A value that points at a variable instead of holding the secret itself. */
const REFERENCE = /^\s*(\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{env:[^}]*\}|<[^>]*>)\s*$/;

/** A variable reference anywhere in a value: `${X}`, `${env:X}`, `$X`, `{env:X}`. */
const REFERENCE_ANYWHERE = /\$\{[^}]*\}|\{env:[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g;

/**
 * The value holds the secret itself, not a pointer to one. `Bearer ${CONTEXT7_KEY}` is a
 * pointer: with the reference and the scheme word taken out, nothing is left.
 */
function isLiteralSecret(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '' || REFERENCE.test(trimmed)) return false;
  const rest = trimmed.replace(REFERENCE_ANYWHERE, '').replace(/^(bearer|basic|token)\b/i, '').trim();
  return rest !== '';
}

/** Any entry in an `env` or `headers` object whose name says secret and whose value is literal. */
function mapHoldsSecret(map: unknown, everyHeader: boolean): boolean {
  if (!isRecord(map)) return false;
  return Object.entries(map).some(
    ([name, value]) => (everyHeader || SECRET_NAME.test(name)) && isLiteralSecret(value)
  );
}

/**
 * A secret in the argument list: the value after `--token`, a `--api-key=value`, or a bare
 * argument shaped like a known token.
 */
function argsHoldSecret(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (TOKEN_SHAPE.test(arg) || /^authorization\s*:/i.test(arg)) return true;
    // `postgres://user:password@host/db`: a connection string passed as an argument.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg) && urlHoldsSecret(arg)) return true;
    // `-e API_TOKEN=value` (docker) or a bare `API_TOKEN=value`.
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(arg);
    if (assignment && SECRET_NAME.test(assignment[1]!) && isLiteralSecret(assignment[2])) return true;
    if (!arg.startsWith('-')) continue;
    const [flag, inline] = arg.split('=', 2) as [string, string | undefined];
    if (!SECRET_NAME.test(flag.replace(/^-+/, ''))) continue;
    if (inline !== undefined) {
      if (isLiteralSecret(inline)) return true;
      continue;
    }
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith('-') && isLiteralSecret(next)) return true;
  }
  return false;
}

/** A password in the URL, or a query parameter whose name says secret. */
function urlHoldsSecret(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.password !== '') return true;
    for (const [name, value] of parsed.searchParams) {
      if (SECRET_NAME.test(name) && isLiteralSecret(value)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Header names that carry a secret whatever they are called. Every header on an MCP entry
 * is counted: a remote server's headers exist to authenticate it, and a header named
 * `X-Workspace` is still a value someone did not want printed.
 */
const EVERY_HEADER = true;

// ─── A JSON server entry (Claude, Cursor, Copilot, VS Code) ────────────

interface EntrySource {
  readonly agent: AgentId;
  readonly sourcePath: string;
  readonly scope: McpScope;
  readonly project: string | null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function fromJsonEntry(key: string, entry: unknown, source: EntrySource): McpServerFound {
  const record = isRecord(entry) ? entry : {};
  const url = typeof record.url === 'string' ? record.url : typeof record.serverUrl === 'string' ? record.serverUrl : null;
  const command = typeof record.command === 'string' ? record.command : null;
  const args = stringArray(record.args);

  const transport: McpTransport = url !== null ? 'remote' : command !== null ? 'local' : 'unknown';
  const identity = url !== null ? (remoteIdentity(url) ?? UNREADABLE_URL) : command !== null ? localIdentity(command, args) : null;
  const holdsCredential =
    mapHoldsSecret(record.env, false) ||
    mapHoldsSecret(record.headers, EVERY_HEADER) ||
    argsHoldSecret(args) ||
    (url !== null && urlHoldsSecret(url));
  const enabled = record.disabled !== true && record.enabled !== false;

  return { ...source, key, transport, identity, holdsCredential, enabled };
}

function serversIn(root: Record<string, unknown>, field: string, source: EntrySource): McpServerFound[] {
  const servers = root[field];
  if (!isRecord(servers)) return [];
  return Object.entries(servers).map(([key, entry]) => fromJsonEntry(key, entry, source));
}

interface JsonSource {
  readonly agent: AgentId;
  readonly path: string;
  readonly field: 'mcpServers' | 'servers';
  readonly scope: McpScope;
  readonly jsonc: boolean;
}

// ─── Codex's TOML ──────────────────────────────────────────────────────

/**
 * Codex's `[mcp_servers.<name>]` tables, with their `.env` and `.http_headers` subtables
 * folded into the server they belong to. Parsed by the shared `parseCodexEntries`; only the
 * credential judgement is made here.
 */
export function parseCodexServers(toml: string, sourcePath: string): McpServerFound[] {
  return identityEngine.parseCodexEntries(toml).map((entry) => ({
    agent: 'codex',
    key: entry.key,
    transport: entry.url !== null ? 'remote' : entry.command !== null ? 'local' : 'unknown',
    identity:
      entry.url !== null ? remoteIdentity(entry.url) : entry.command !== null ? localIdentity(entry.command, entry.args) : null,
    sourcePath,
    scope: 'user',
    project: null,
    holdsCredential:
      isLiteralSecret(entry.bearerToken) ||
      mapHoldsSecret(entry.env, false) ||
      mapHoldsSecret(entry.headers, EVERY_HEADER) ||
      argsHoldSecret(entry.args) ||
      (entry.url !== null && urlHoldsSecret(entry.url)),
    enabled: entry.enabled,
  }));
}

/**
 * Codex's `[mcp_servers.<name>]` servers with their values raw, for `mcp-sync.ts`, which
 * copies a server that holds no secret into another agent. The values may be secrets: never
 * print them.
 */
export function codexEntries(toml: string): readonly CodexEntry[] {
  return identityEngine.parseCodexEntries(toml);
}

// ─── The whole machine ─────────────────────────────────────────────────

/**
 * Every MCP server every agent on this machine is set up with, from their config files.
 *
 * A missing file is skipped. A file that cannot be read or parsed is listed in `unreadable`
 * with the cause, never thrown: the person asked what is here, and one broken file must not
 * hide the rest.
 */
export async function readAgentInventory(options: InventoryOptions): Promise<AgentInventory> {
  const { home, repoPath } = options;
  const servers: McpServerFound[] = [];
  const unreadable: UnreadableFile[] = [];

  const claudeDir = join(home, '.claude');
  const cursorPaths = resolveCursorPaths(home);
  const copilotDir = options.copilotDir ?? resolveCopilotPaths(home).copilotDir;
  const codexConfig = join(options.codexDir ?? resolveCodexPaths(home).codexDir, 'config.toml');

  const jsonSources: JsonSource[] = [
    // Claude Code: `~/.claude.json` is where `claude mcp add` writes; the other two are read
    // by older releases and by hand-written setups.
    { agent: 'claude', path: join(claudeDir, 'settings.json'), field: 'mcpServers', scope: 'user', jsonc: false },
    { agent: 'claude', path: join(claudeDir, 'mcp.json'), field: 'mcpServers', scope: 'user', jsonc: false },
    { agent: 'cursor', path: cursorPaths.mcpJsonPath, field: 'mcpServers', scope: 'user', jsonc: true },
    { agent: 'copilot', path: join(copilotDir, 'mcp-config.json'), field: 'mcpServers', scope: 'user', jsonc: false },
    // VS Code's agent mode (Copilot) keeps its own list under `servers`, as JSONC.
    ...(options.vscodeUserDirs ?? vscodeUserDirs(home)).map(
      (dir): JsonSource => ({ agent: 'copilot', path: join(dir, 'mcp.json'), field: 'servers', scope: 'user', jsonc: true })
    ),
    ...(repoPath === null
      ? []
      : [
          { agent: 'claude', path: join(repoPath, '.mcp.json'), field: 'mcpServers', scope: 'repo', jsonc: false },
          { agent: 'cursor', path: join(repoPath, '.cursor', 'mcp.json'), field: 'mcpServers', scope: 'repo', jsonc: true },
          { agent: 'copilot', path: join(repoPath, '.vscode', 'mcp.json'), field: 'servers', scope: 'repo', jsonc: true },
        ] satisfies JsonSource[]),
  ];

  // `~/.claude.json` holds the user-wide list AND one list per project the person opened.
  const claudeJsonPath = join(home, '.claude.json');
  const claudeJson = await readJsonObject(claudeJsonPath, false);
  if (claudeJson.kind === 'unreadable') unreadable.push({ path: claudeJsonPath, cause: claudeJson.cause });
  if (claudeJson.kind === 'ok') {
    const base = { agent: 'claude' as const, sourcePath: claudeJsonPath };
    servers.push(...serversIn(claudeJson.root, 'mcpServers', { ...base, scope: 'user', project: null }));
    const projects = claudeJson.root.projects;
    if (isRecord(projects)) {
      for (const [project, settings] of Object.entries(projects)) {
        if (!isRecord(settings)) continue;
        servers.push(...serversIn(settings, 'mcpServers', { ...base, scope: 'project', project }));
      }
    }
  }

  const parsed = await Promise.all(
    jsonSources.map(async (source) => ({
      source,
      result: await readJsonObject(source.path, source.jsonc, source.scope === 'repo' ? repoPath : null),
    }))
  );
  for (const { source, result } of parsed) {
    if (result.kind === 'unreadable') unreadable.push({ path: source.path, cause: result.cause });
    if (result.kind !== 'ok') continue;
    servers.push(
      ...serversIn(result.root, source.field, { agent: source.agent, sourcePath: source.path, scope: source.scope, project: null })
    );
  }

  const codex = await readText(codexConfig);
  if (codex.kind === 'unreadable') unreadable.push({ path: codexConfig, cause: codex.cause });
  if (codex.kind === 'ok') servers.push(...parseCodexServers(codex.text, codexConfig));

  return { servers, unreadable };
}

/** One server as a person thinks of it: an agent, a key, and what it is. */
export interface DistinctServer {
  readonly agent: AgentId;
  readonly key: string;
  readonly transport: McpTransport;
  readonly identity: string | null;
  /** Every place it is set, as found. */
  readonly sources: readonly McpServerFound[];
  readonly holdsCredential: boolean;
  /** On in at least one place it is set. */
  readonly enabled: boolean;
}

/**
 * Fold the copies of one server into one entry.
 *
 * Claude Code repeats a project-scoped server once per project in `~/.claude.json`; a
 * machine where Harbor is bound in 60 repos would otherwise list Harbor 60 times. The same
 * agent, key and identity are one server set in several places.
 */
export function distinctServers(servers: readonly McpServerFound[]): DistinctServer[] {
  const byKey = new Map<string, McpServerFound[]>();
  for (const server of servers) {
    const id = `${server.agent}\u0000${server.key}\u0000${server.identity ?? ''}`;
    byKey.set(id, [...(byKey.get(id) ?? []), server]);
  }
  return [...byKey.values()].map((sources) => {
    const first = sources[0]!;
    return {
      agent: first.agent,
      key: first.key,
      transport: first.transport,
      identity: first.identity,
      sources,
      holdsCredential: sources.some((source) => source.holdsCredential),
      enabled: sources.some((source) => source.enabled),
    };
  });
}

/** `~/.cursor/mcp.json`, or `this repo's .mcp.json`, for a person reading a terminal. */
export function displayPath(path: string, home: string, repoPath: string | null): string {
  if (repoPath !== null && path.startsWith(`${repoPath}${sep}`)) return `this repo's ${path.slice(repoPath.length + 1)}`;
  if (path === home) return '~';
  if (path.startsWith(`${home}${sep}`)) return `~${sep}${path.slice(home.length + 1)}`;
  return path;
}
