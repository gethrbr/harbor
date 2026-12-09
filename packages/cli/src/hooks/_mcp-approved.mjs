// Harbor Guard rule B: only approved MCP servers run.
//
// A workspace keeps one list of the servers it trusts, by what each server is: a remote server's
// host (`mcp.linear.app`) or a local server's program and package, as `harbor scan` prints
// them. The hook sees only the server key (`mcp__<key>__<tool>`), which is whatever the
// installer typed, so it looks the key up in the host's own config and names the server with
// the scan's code (`_mcp-identity.mjs`).
//
// A key no config names (a server built into the agent, like Claude Code's `claude-in-chrome`,
// or one a plugin or a connector adds) is named by its key, `claude-in-chrome (no config)`,
// and is unapproved until that name is on the list: "only approved servers run" has no
// side door. Harbor's own host passes, and a call with no server (see `cursorServerIdentity`)
// or no HOME to read fails open. `HOME` and `CODEX_HOME` are read per call, not at import.

import { existsSync, readFileSync } from 'node:fs';

import { UNREADABLE_URL, entryIdentity, isOpaqueIdentity, jsonEntryFields, parseCodexEntries, remoteIdentity } from './_mcp-identity.mjs';
import { PROD_MCP_URL, copilotMcpConfigPath, hostAgentName, hostIsCopilot, savedMcpUrl, stripJsonComments } from './_shared.mjs';
import { homeNow, isAbsolutePath, onWindows, pathApi, samePath } from './_os-path.mjs';

// `node:path` for the platform the hook answers for (`_os-path.mjs`).
const dirname = (path) => pathApi().dirname(path);
const join = (...parts) => pathApi().join(...parts);

/**
 * Harbor's own MCP host(s), always approved: the rule must never cut off Harbor itself.
 *
 * By identity, never by key or tool name. A repo's `.mcp.json` can install any
 * server under the key `harbor`, and any server can name a tool `harbor_*`; neither says
 * the server is Harbor. Production's host, and the `HARBOR_MCP_URL` override a developer
 * sets (whoever controls the environment controls the hooks anyway), read at call time.
 * Not every `localhost`: a local server is not Harbor because it is local. The one the
 * person's own sign-in saved is (`savedMcpUrl`, a local app they signed in to).
 */
function harborHosts() {
  const hosts = new Set([remoteIdentity(PROD_MCP_URL)]);
  const override = process.env.HARBOR_MCP_URL?.trim() || '';
  if (override !== '') hosts.add(remoteIdentity(override));
  const saved = savedMcpUrl();
  if (saved !== null) hosts.add(remoteIdentity(saved));
  hosts.delete(null);
  return hosts;
}

/** A JSON object from a file, or `null` when it is missing, unreadable or not an object. */
function readJsonObject(path) {
  try {
    if (!existsSync(path)) return null;
    const root = JSON.parse(stripJsonComments(readFileSync(path, 'utf8')));
    return root !== null && typeof root === 'object' && !Array.isArray(root) ? root : null;
  } catch {
    return null;
  }
}

/** `root[field][key]`, when both levels are objects. */
function entryIn(root, field, key) {
  const servers = root?.[field];
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return undefined;
  return Object.prototype.hasOwnProperty.call(servers, key) ? servers[key] : undefined;
}

/** `cwd` and each folder above it, nearest first. */
function ancestors(cwd) {
  const out = [];
  let dir = null;
  if (isAbsolutePath(cwd)) {
    // On Windows `C:\repo\` is `C:\repo`, and a bare root keeps its separator (`C:\`).
    const root = pathApi().parse(cwd).root;
    dir = onWindows() ? (cwd.length > root.length ? cwd.replace(/[\\/]+$/, '') : cwd) : cwd.replace(/\/+$/, '') || '/';
  }
  while (dir !== null) {
    out.push(dir);
    const up = dirname(dir);
    dir = up === dir ? null : up;
  }
  return out;
}

/**
 * `~/.claude.json`'s project for a folder. Claude Code on Windows keys a project by its path
 * with `/` separators (`C:/Users/x/repo`), and a drive letter's case can differ, so there
 * any spelling of the same folder counts. Elsewhere the key is the path as written.
 */
function projectFor(projects, dir) {
  if (Object.prototype.hasOwnProperty.call(projects, dir)) return projects[dir];
  if (!onWindows()) return undefined;
  const found = Object.keys(projects).find((name) => samePath(name, dir));
  return found === undefined ? undefined : projects[found];
}

/**
 * Claude Code's entry for a key, in Claude Code's own order: the project's local list in
 * `~/.claude.json` (for `cwd` or a folder above it), then the repo's `.mcp.json` (up to the
 * repo root), then the user lists.
 */
function claudeEntry(key, home, cwd) {
  const claudeJson = readJsonObject(join(home, '.claude.json'));
  const dirs = ancestors(cwd);
  const projects = claudeJson?.projects;
  if (projects !== null && typeof projects === 'object') {
    for (const dir of dirs) {
      const local = entryIn(projectFor(projects, dir), 'mcpServers', key);
      if (local !== undefined) return local;
    }
  }
  for (const dir of dirs) {
    const shared = entryIn(readJsonObject(join(dir, '.mcp.json')), 'mcpServers', key);
    if (shared !== undefined) return shared;
    if (existsSync(join(dir, '.git'))) break;
  }
  const user = entryIn(claudeJson, 'mcpServers', key);
  if (user !== undefined) return user;
  for (const file of ['settings.json', 'mcp.json']) {
    const found = entryIn(readJsonObject(join(home, '.claude', file)), 'mcpServers', key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Codex's entry for a key, from `$CODEX_HOME/config.toml`. */
function codexEntry(key, home) {
  const codexHome = process.env.CODEX_HOME && process.env.CODEX_HOME.trim() !== '' ? process.env.CODEX_HOME : join(home, '.codex');
  try {
    const path = join(codexHome, 'config.toml');
    if (!existsSync(path)) return undefined;
    return parseCodexEntries(readFileSync(path, 'utf8')).find((entry) => entry.key === key);
  } catch {
    return undefined;
  }
}

/** Copilot's entry for a key, from its `mcp-config.json`. */
function copilotEntry(key) {
  return entryIn(readJsonObject(copilotMcpConfigPath()), 'mcpServers', key);
}

/**
 * What the server of one Cursor `beforeMCPExecution` call is, or `null` when the payload
 * names none. Cursor's `preToolUse` sends no server, but this event carries the server's live config:
 * `url` for a remote server, else `command` (the launch command and its args joined with
 * single spaces), else the server's key when Cursor found no config.
 *
 * The joined string is matched, never split, since an argument holding a space would read as
 * another server. It is compared with the same join of each entry in Cursor's `mcp.json`
 * files (the project's, then `~/.cursor/mcp.json`), and the entry's real args name it. No
 * entry, or entries that join the same but differ: `<program> ?`, a name no list approves.
 */
export function cursorServerIdentity(input, cwd) {
  const url = typeof input?.url === 'string' && input.url.trim() !== '' ? input.url : input?.mcp_server_url;
  if (typeof url === 'string' && url.trim() !== '') return remoteIdentity(url.trim()) ?? UNREADABLE_URL;
  const command = typeof input?.command === 'string' ? input.command : '';
  if (command.trim() === '') return null;
  const home = homeNow();
  const files = [...ancestors(cwd).map((dir) => join(dir, '.cursor', 'mcp.json')), ...(home === '' ? [] : [join(home, '.cursor', 'mcp.json')])];
  const found = new Set();
  for (const file of files) {
    const servers = readJsonObject(file)?.mcpServers;
    if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) continue;
    for (const [key, entry] of Object.entries(servers)) {
      const fields = jsonEntryFields(entry);
      if (fields.url !== null || fields.command === null) {
        // A key that names an entry this cannot read as a command makes the key unknown
        // (commit review): `null` here never passes as an identity below.
        if (key === command) found.add(null);
        continue;
      }
      // Live, cursor-agent 2026.04.16: a server
      // from `~/.cursor/mcp.json` arrives as its key (`command: "approved"`), config found
      // and server run. The key names the entry Cursor ran, so the entry names it. Two
      // files giving the key different entries still read as unknown, below.
      if (key !== command && [fields.command, ...fields.args].filter(Boolean).join(' ') !== command) continue;
      found.add(entryIdentity(fields));
    }
  }
  if (found.size === 1) {
    const [identity] = found;
    if (typeof identity === 'string' && identity !== '') return identity;
  }
  // Only the program's own file name, cut to a plain shape: this lands in a refusal.
  const file = command.trim().split(/\s+/)[0].split(/[\\/]/).pop() ?? '';
  const program = file.replace(/[^\w.@+-]/g, '').slice(0, 60).toLowerCase();
  return `${program === '' ? 'server' : program} ?`;
}

/** What the server under this key is, or `null` when no config this host reads names it. */
function lookUpIdentity(key, cwd) {
  const home = homeNow();
  if (home === '') return null;
  const host = hostIsCopilot() ? 'copilot' : hostAgentName();
  // Each lookup answers the entry's `{ url, command, args }`, or `undefined`.
  const json = (entry) => (entry === undefined ? undefined : jsonEntryFields(entry));
  const claude = () => json(claudeEntry(key, home, cwd));
  const codex = () => codexEntry(key, home);
  const copilot = () => json(copilotEntry(key));
  const tries = host === 'copilot' ? [copilot] : host === 'codex' ? [codex] : host === 'claude' ? [claude] : [claude, codex];
  for (const attempt of tries) {
    const fields = attempt();
    if (fields !== undefined) return entryIdentity(fields);
  }
  return null;
}

/**
 * One hook process answers one call, but asks for the same server up to four times
 * (`mcpCallOf`'s callers), so a lookup is kept for the process. Keyed on the key, the cwd
 * and the home, which a test moves.
 */
const identityCache = new Map();

/** The suffix of a server named by its key because no config names it. */
export const NO_CONFIG = '(no config)';

/**
 * The name of a server no config names: its key, cut to a plain shape (it lands in a
 * refusal and on the page), and marked so it never equals a host or a local program. A key
 * spelled `mcp.linear.app` must not borrow that host's approval.
 */
export function keyIdentity(key) {
  const plain = String(key).replace(/[^\w.@+-]/g, '').slice(0, 60);
  return plain === '' ? null : `${plain} ${NO_CONFIG}`;
}

/**
 * The identity of the server under `key`, cached for this process: what its config says it
 * is, or its key (`keyIdentity`) when no config names it. `null` only with no HOME to read.
 */
export function serverIdentity(key, cwd) {
  const cacheKey = `${homeNow()}\u0000${process.env.CODEX_HOME ?? ''}\u0000${cwd ?? ''}\u0000${key}`;
  if (identityCache.has(cacheKey)) return identityCache.get(cacheKey);
  let identity = null;
  try {
    identity = lookUpIdentity(key, cwd);
    if (identity === null && homeNow() !== '') identity = keyIdentity(key);
  } catch {
    identity = null;
  }
  identityCache.set(cacheKey, identity);
  return identity;
}

/** An identity compared the way a person types it: trimmed, lower case. */
function normal(value) {
  return String(value).trim().toLowerCase();
}

/**
 * Whether `identity` is on the list. Approving a host approves it reached through a bridge
 * too: `mcp.posthog.com` covers `mcp.posthog.com via mcp-remote`.
 */
export function isApproved(list, identity) {
  // A name that hides part of the command stands for many servers: never approved.
  if (isOpaqueIdentity(identity)) return false;
  const wanted = normal(identity);
  const host = wanted.split(' via ')[0];
  return list.some((entry) => {
    const approved = normal(entry);
    return approved !== '' && (approved === wanted || approved === host);
  });
}

/**
 * The identity of an unapproved server this call reaches, or `null` when the rule does not
 * apply: a matcher that is not an approved list, a call with no server, a server with no
 * identity, Harbor's own server (by host), or one on the list.
 *
 * `identityOf` stands in for the config lookup (tests pass a map).
 */
export function unapprovedServer(matcher, call, cwd, identityOf = serverIdentity) {
  if (!matcher || !Array.isArray(matcher.mcpApproved) || !call) return null;
  if (typeof call.server !== 'string' || call.server === '') return null;
  const identity = identityOf(call.server, cwd);
  return approvalOf(matcher.mcpApproved, identity) === 'unapproved' ? identity : null;
}

/**
 * What the list says about one server, the single answer the hook and `harbor scan` share:
 * `'unknown'` when no identity could be read (the hook lets the call through), `'harbor'`
 * for Harbor's own server by host, then `'approved'` or `'unapproved'`.
 */
export function approvalOf(list, identity) {
  if (typeof identity !== 'string' || identity === '') return 'unknown';
  if (harborHosts().has(normal(identity))) return 'harbor';
  return isApproved(Array.isArray(list) ? list : [], identity) ? 'approved' : 'unapproved';
}
