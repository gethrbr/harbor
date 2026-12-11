// What an MCP server is, from its config entry: the host of a remote URL, or the program and
// package of a local command. Shared by `harbor scan` (`src/agent-inventory.ts`) and Harbor
// Guard rule B (`_mcp-approved.mjs`), so both name a server the same way. A server is
// approved by what it is, not what it is called: the key is whatever the installer typed.
//
// Hand-written ESM, because hooks cannot import the CLI's TypeScript; the types live in
// `_mcp-identity.d.mts`. Pure: no file reads, no network, no child process.
//
// Never returns a secret. An identity is a host, or a program and a package; no other
// argument, no header, no `env` value.

import { basename } from 'node:path';

/** A name that says its value is a secret. */
export const SECRET_NAME = /(token|secret|passw(or)?d|pass$|api[-_]?key|apikey|auth|credential|cookie|session|private[-_]?key|access[-_]?key|^key$|_key$|-key$|^pat$|_pat$)/i;
/** Prefixes of well-known token formats, for a secret passed as a bare argument. */
export const TOKEN_SHAPE = /^(gh[pousr]_|github_pat_|glpat-|sk-|xox[abpr]-|AKIA|ASIA|AIza|Bearer\s)/;

/** Programs that run a package by name. The package, not the launcher, is the identity. */
const PACKAGE_LAUNCHERS = new Set(['npx', 'pnpx', 'bunx', 'uvx']);
/** `pnpm dlx pkg`, `npm exec pkg`, `yarn dlx pkg`. */
const SUBCOMMAND_LAUNCHERS = {
  pnpm: new Set(['dlx', 'exec']),
  npm: new Set(['exec', 'x']),
  yarn: new Set(['dlx']),
  bun: new Set(['x']),
};
/** Interpreters whose first positional argument is the script, and therefore the identity. */
const INTERPRETERS = new Set(['node', 'python', 'python3', 'deno', 'bun', 'ruby']);
/** Launcher flags whose value is the package itself. */
const PACKAGE_FLAGS = new Set(['-p', '--package', '--from']);
/**
 * Launcher flags whose value is neither the package nor safe to print: an index URL can carry
 * a password, and `npx -c` takes a shell command.
 */
const LAUNCHER_VALUE_FLAGS = new Set([
  '-c', '--call', '--registry', '--userconfig', '--cache', '-i', '--index', '--index-url',
  '--extra-index-url', '--default-index', '--find-links', '-f', '--with', '--with-requirements',
  '--python', '--prefix', '--workspace', '-w',
]);
/** Packages that only relay a local agent to a remote MCP server named by a URL argument. */
const REMOTE_BRIDGES = new Set(['mcp-remote', 'supergateway', 'mcp-proxy']);
/** Launcher switches with no value that change nothing about what runs. */
const KNOWN_LAUNCHER_SWITCHES = new Set([
  '-y', '--yes', '--no', '-q', '--quiet', '--silent', '--no-install', '--ignore-existing',
  '--prefer-offline', '--prefer-online', '--offline', '--isolated', '--refresh',
]);
/**
 * A bridge spelled as its bare name, or with a plain version or dist-tag. Never an alias
 * or a source: `mcp-remote@npm:evil`, `mcp-remote@file:...` or `@github:` install something
 * else under the bridge's name.
 */
const PLAIN_BRIDGE_SPEC = /^(mcp-remote|supergateway|mcp-proxy)(?:@[\w.^~<>=*|-]+)?$/;

/**
 * The launcher's own flags (`head`, everything before the package) that change what runs:
 * a source or extra code (`--registry`, `--with`, `--index-url`, `--prefix`), each shown as
 * `flag value` with the value made safe to print, and the first flag this does not know.
 * Harmless switches (`-y`) and package flags (read by `packageFlags`) are skipped.
 */
/**
 * A launcher option's value made safe to print, stricter than `safeSpec`: an absolute
 * http(s) URL at the start is `scheme://host[:port]`, and `/…` in place of any path (`/_auth/<token>/`);
 * anything else URL-like, or holding `@` or `:`, is `?`; a plain name goes through
 * `safeSpec`. `?` makes the whole name unapprovable (`isOpaqueIdentity`).
 */
function optionValue(value) {
  const trimmed = String(value).trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      // A path, query or fragment is never printed (it can hold a token), and is never
      // dropped silently either: two registries on one host would share a name. `/…`
      // marks the name as hiding part of the command (`isOpaqueIdentity`).
      const bare = (url.pathname === '/' || url.pathname === '') && url.search === '' && url.hash === '';
      return `${url.protocol}//${url.host}${bare ? '' : '/…'}`;
    } catch {
      return '?';
    }
  }
  if (/[a-z][a-z0-9+.-]*:\/\/|[@:]/i.test(trimmed)) return '?';
  return safeSpec(trimmed) ?? '?';
}

/**
 * Whether a name hides part of the command, so it stands for more than one server and must
 * never be approved: a `?` or `…` where a value could not be shown, an option this does not know,
 * or a launcher's `-c` shell command.
 */
export function isOpaqueIdentity(identity) {
  const name = String(identity);
  return /(^|\s)\?(\s|$)/.test(name) || name.includes('…') || name.includes('(unrecognised option') || /^\S+ -c$/.test(name);
}

function readLauncherHead(head) {
  const options = [];
  let unknown = null;
  for (let index = 0; index < head.length; index += 1) {
    const arg = head[index];
    if (!arg.startsWith('-') || KNOWN_LAUNCHER_SWITCHES.has(arg)) continue;
    const [flag, inline] = arg.split('=', 2);
    if (PACKAGE_FLAGS.has(flag)) {
      if (inline === undefined) index += 1;
      continue;
    }
    if (isCallFlag(arg)) continue;
    const secret = SECRET_NAME.test(flag.replace(/^-+/, ''));
    if (LAUNCHER_VALUE_FLAGS.has(flag) || secret) {
      const value = inline ?? head[index + 1];
      if (inline === undefined) index += 1;
      options.push(`${flag} ${secret || value === undefined ? '?' : optionValue(value)}`);
      continue;
    }
    unknown ??= /^--?[A-Za-z][A-Za-z0-9-]{0,40}$/.test(flag) ? flag : '?';
  }
  return { options, unknown };
}

/**
 * A launcher flag that runs a shell command instead of the package, as npm reads it:
 * `-c`, `--call`, an abbreviation npm expands to `--call` (`--cal`, `--ca`), or a bundle of
 * short switches holding `c` (`-yc`).
 */
function isCallFlag(arg) {
  const flag = arg.split('=')[0];
  if (flag.startsWith('--')) return flag.length > 3 && 'call'.startsWith(flag.slice(2));
  return /^-[A-Za-z]*c/.test(flag);
}
/** Interpreter flags whose value is code. The program alone is printed then. */
const CODE_FLAGS = new Set(['-c', '-e', '--eval', '-p', '--print']);
/** Docker flags that take a value, so the image is not mistaken for one. */
const DOCKER_VALUE_FLAGS = new Set([
  '-e', '--env', '--env-file', '-v', '--volume', '-p', '--publish', '--name', '--network',
  '-w', '--workdir', '-u', '--user', '--entrypoint', '--mount', '-l', '--label', '--platform',
  '--add-host', '--cpus', '-m', '--memory', '--pull',
]);

/** Bridges whose remote URL is their first argument (`mcp-remote <url> [port] [flags]`). */
const POSITIONAL_BRIDGES = new Set(['mcp-remote', 'mcp-proxy']);
/** supergateway's flags whose value is the remote URL; it takes no positional URL. */
const SUPERGATEWAY_URL_FLAGS = new Set(['--sse', '--streamableHttp', '--streamable-http']);

/** A URL's host when `value` is an http(s) URL, else `null`. */
function httpHost(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? remoteIdentity(value) : null;
}

/**
 * The host a bridge relays to, read the way that bridge reads its own arguments (`rest`,
 * everything after the bridge package), or `null` when it is not exactly one URL.
 *
 * Every other reading names a server the bridge does not reach: a `--registry` value
 * before the package, a positional URL that supergateway ignores for its `--sse`, a second
 * URL flag. `null` here leaves the bridge package itself as the identity, which approves
 * nothing unless someone approves the bridge as such.
 */
function bridgedHost(bridge, rest) {
  if (POSITIONAL_BRIDGES.has(bridge)) return httpHost(rest[0]);
  if (bridge !== 'supergateway') return null;
  const urls = [];
  for (let index = 0; index < rest.length; index += 1) {
    const [flag, inline] = rest[index].split('=', 2);
    if (!SUPERGATEWAY_URL_FLAGS.has(flag)) continue;
    urls.push(inline ?? rest[index + 1]);
    if (inline === undefined) index += 1;
  }
  return urls.length === 1 ? httpHost(urls[0]) : null;
}

/** The index of the first argument that is not a flag, as `firstPositional` reads it, or -1. */
function firstPositionalIndex(args, valueFlags = new Set()) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') return index + 1 < args.length ? index + 1 : -1;
    if (arg.startsWith('-')) {
      const secretFlag = !arg.includes('=') && SECRET_NAME.test(arg.replace(/^-+/, ''));
      if (valueFlags.has(arg) || secretFlag) index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

/** `@scope/name@1.2.3` → `@scope/name`; `name@latest` → `name`; `pkg==1.0` → `pkg`. */
function withoutVersion(spec) {
  const pinned = spec.split('==')[0];
  const at = pinned.lastIndexOf('@');
  return at > 0 ? pinned.slice(0, at) : pinned;
}

/**
 * A package, image or script argument made safe to print, or `null` when it cannot be.
 *
 * These arguments are not always names. `npx https://user:TOKEN@host/pkg.tgz` is a URL
 * with a credential in it, and `withoutVersion` alone would cut it at the userinfo's `@` and
 * print `https://user:TOKEN`. A URL becomes its host and path, nothing else; anything that
 * looks like an assignment, a token or code is not printed at all.
 */
export function safeSpec(spec) {
  const trimmed = spec.trim();
  if (trimmed === '') return null;
  const urlAt = trimmed.search(/[a-z][a-z0-9+.-]*:\/\//i);
  if (urlAt !== -1) {
    try {
      const url = new URL(trimmed.slice(urlAt));
      return `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
    } catch {
      return null;
    }
  }
  // `user:secret@host` carries a credential. Read before `withoutVersion`, which cuts at the
  // last `@` and would leave `user:secret` looking like a name. No `@` before the colon, so an
  // npm alias (`pkg@npm:other`) is still read below.
  if (/^[^/@]*:[^/]*@/.test(trimmed)) return null;
  // A pip pin (`pkg==1.0`) is a version, not an assignment: drop it before looking for `=`.
  const name = withoutVersion(trimmed);
  if (/\s|=|^[^/]*:[^/]*@/.test(name) || TOKEN_SHAPE.test(name)) return null;
  return name;
}

/** `/usr/local/bin/npx.cmd` → `npx`. */
function programName(command) {
  // Split on both separators: a Windows path in a config read on any machine is still a path.
  const file = command.trim().split(/[\\/]/).pop() ?? '';
  return (file.split(/\s+/)[0] ?? '').replace(/\.(cmd|exe|bat|ps1)$/i, '').toLowerCase();
}

/** The first argument that is not a flag. `undefined` when there is none. */
function firstPositional(args, valueFlags = new Set()) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') return args[index + 1];
    if (arg.startsWith('-')) {
      // `npx --token X pkg`: the value after a secret-named flag is never the package.
      const secretFlag = !arg.includes('=') && SECRET_NAME.test(arg.replace(/^-+/, ''));
      if (valueFlags.has(arg) || secretFlag) index += 1;
      continue;
    }
    return arg;
  }
  return undefined;
}

/** Every package named through `-p pkg`, `--package=pkg` or `--from pkg`, in order. */
function packageFlags(args) {
  const found = [];
  for (let index = 0; index < args.length; index += 1) {
    const [flag, inline] = args[index].split('=', 2);
    if (!PACKAGE_FLAGS.has(flag)) continue;
    const value = inline ?? args[index + 1];
    if (inline === undefined) index += 1;
    if (value !== undefined) found.push(value);
  }
  return found;
}

/** The first package flag's value, for the launchers whose subcommand takes one. */
function packageFlag(args) {
  return packageFlags(args)[0];
}

/**
 * The program and the package of a local command. Never any other argument: those are where
 * a `--token value` lives.
 */
export function localIdentity(command, args) {
  const identity = localIdentityParts(command, args);
  // A bare program (`docker`, `./mcp.linear.app`, `localhost`) is marked local, so no
  // local identity can equal a remote host: a program named like an approved host, or
  // like Harbor's, must not borrow its approval. Every other local identity has a space,
  // and a bare one never does: `programName` ends the program at the first whitespace, so
  // `/tmp/mcp.linear.app via mcp-remote` cannot pass as a bridged name.
  return identity === null || identity.includes(' ') ? identity : `${identity} (local)`;
}

/** `localIdentity` before a bare program is marked local. */
function localIdentityParts(command, args) {
  const program = programName(command);
  if (program === '') return null;
  const named = (prefix, spec) => {
    const safe = spec === undefined ? null : safeSpec(spec);
    return safe === null ? prefix : `${prefix} ${safe}`;
  };

  if (PACKAGE_LAUNCHERS.has(program)) {
    const at = firstPositionalIndex(args, LAUNCHER_VALUE_FLAGS);
    const head = at === -1 ? args : args.slice(0, at);
    const { options, unknown } = readLauncherHead(head);
    // `npx -c '<cmd>' mcp-remote https://approved` runs `<cmd>`, so no package names it.
    // The launcher's own flags are read; past an option this does not know, npm may have
    // taken the next word as its value, so where the package ends is unknown and a `-c`
    // anywhere counts.
    if (head.some(isCallFlag) || (unknown !== null && args.some(isCallFlag))) return `${program} -c`;
    // Past an unknown option the package itself may be misread: a name that matches only
    // when approved exactly as written, never a package or a bridge's host.
    if (unknown !== null) return `${program} (unrecognised option ${unknown})`;
    const positional = at === -1 ? undefined : args[at];
    const flagged = packageFlags(args);
    // An option that changes where the code comes from (`--registry`, `--with`) is part of
    // what the server IS: `npx --registry evil.example mcp-remote https://approved` is not the
    // approved host's bridge, so no bridge is read and the options are named.
    if (options.length > 0) {
      const pkg =
        flagged.length > 0
          ? flagged.map((spec) => `-p ${safeSpec(spec) ?? '?'}`).join(' ')
          : positional === undefined
            ? ''
            : (safeSpec(positional) ?? '?');
      return `${program} ${options.join(' ')}${pkg === '' ? '' : ` ${pkg}`}`;
    }
    // `npx -p pkg bin` runs a binary of `pkg`, so one `-p` package is the identity. With
    // several, the binary can come from any of them, so every one is named: naming only the
    // first let `-p mcp-remote -p evil evil https://mcp.linear.app` pass as Linear. Never a
    // bridge reading here: the binary that runs need not be the bridge.
    if (flagged.length === 1) return named(program, flagged[0]);
    if (flagged.length > 1) return `${program} -p ${flagged.map((spec) => safeSpec(spec) ?? '?').join(' -p ')}`;
    // `npx mcp-remote https://mcp.posthog.com/sse`: the package is a bridge, and the server
    // the agent reaches is the URL's host. Approving "mcp-remote" would approve every server.
    // Only a bridge spelled plainly (`PLAIN_BRIDGE_SPEC`), with no launcher option before
    // it (both handled above), is read as one.
    const plain = positional !== undefined && PLAIN_BRIDGE_SPEC.test(positional);
    const bridge = plain ? withoutVersion(positional) : '';
    const bridged = plain && REMOTE_BRIDGES.has(bridge) ? bridgedHost(bridge, args.slice(at + 1)) : null;
    if (bridged !== null) return `${bridged} via ${bridge}`;
    return named(program, positional);
  }

  const subcommands = SUBCOMMAND_LAUNCHERS[program];
  const sub = firstPositional(args);
  if (subcommands && sub && subcommands.has(sub)) {
    const rest = args.slice(args.indexOf(sub) + 1);
    return named(`${program} ${sub}`, packageFlag(rest) ?? firstPositional(rest, LAUNCHER_VALUE_FLAGS));
  }

  if (program === 'docker' || program === 'podman') {
    const runAt = args.indexOf('run');
    if (runAt === -1) return program;
    const image = firstPositional(args.slice(runAt + 1), DOCKER_VALUE_FLAGS);
    return named(program, image?.split('@')[0]);
  }

  if (INTERPRETERS.has(program)) {
    if (args.some((arg) => CODE_FLAGS.has(arg.split('=')[0]))) return program;
    const moduleAt = args.indexOf('-m');
    if (moduleAt !== -1) return named(`${program} -m`, args[moduleAt + 1]);
    const script = firstPositional(args);
    return named(program, script === undefined ? undefined : basename(script));
  }

  return program;
}

/** The host of a remote server's URL, lower case, port kept. `null` when it is not a URL. */
export function remoteIdentity(url) {
  try {
    const host = new URL(url).host.toLowerCase();
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

/** A JSON config entry's URL, command and args, the fields an identity is read from. */
export function jsonEntryFields(entry) {
  const record = entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
  const url = typeof record.url === 'string' ? record.url : typeof record.serverUrl === 'string' ? record.serverUrl : null;
  const command = typeof record.command === 'string' ? record.command : null;
  const args = Array.isArray(record.args) ? record.args.filter((item) => typeof item === 'string') : [];
  return { url, command, args };
}

/**
 * A server whose URL is there but does not parse. No host can connect to it, so refusing
 * it costs nothing, and a name no list approves keeps it from passing as unknown (which the
 * hook lets through).
 */
export const UNREADABLE_URL = '? (unreadable url)';

/** The identity of an entry's fields: the URL's host, else the command's, else `null`. */
export function entryIdentity({ url, command, args }) {
  if (url !== null) return remoteIdentity(url) ?? UNREADABLE_URL;
  if (command !== null) return localIdentity(command, args);
  return null;
}

// ─── Codex's TOML ──────────────────────────────────────────────────────
// Zero dependencies: no TOML parser. Codex's `[mcp_servers.<name>]` tables are read line by
// line, which is all this needs.

/** `mcp_servers."my.server".env` → `['mcp_servers', 'my.server', 'env']`. */
function tomlPath(header) {
  const segments = [];
  let current = '';
  let quote = null;
  for (const ch of header) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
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
  return segments;
}

/** Every quoted string in a TOML fragment, in order. Basic strings unescape through JSON. */
function tomlStrings(fragment) {
  const found = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
  for (let match = pattern.exec(fragment); match !== null; match = pattern.exec(fragment)) {
    if (match[2] !== undefined) {
      found.push(match[2]);
      continue;
    }
    try {
      found.push(JSON.parse(`"${match[1]}"`));
    } catch {
      found.push(match[1] ?? '');
    }
  }
  return found;
}

/** `{ API_KEY = "x", MODE = "y" }` → `{ API_KEY: 'x', MODE: 'y' }`. */
function tomlInlineTable(fragment) {
  const table = {};
  const pattern = /(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
  for (let match = pattern.exec(fragment); match !== null; match = pattern.exec(fragment)) {
    table[match[1] ?? match[2] ?? ''] = match[3] ?? match[4] ?? '';
  }
  return table;
}

/** The value of a `key = value` line, reading on while a `[` array or `{` table is open. */
function tomlValue(lines, start, first) {
  let value = first;
  let index = start;
  const opens = (text) => (text.match(/[[{]/g) ?? []).length - (text.match(/[\]}]/g) ?? []).length;
  while (opens(value.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '')) > 0 && index + 1 < lines.length) {
    index += 1;
    value += `\n${lines[index]}`;
  }
  return { value, next: index };
}

/**
 * Codex's `[mcp_servers.<name>]` tables as raw entries, with their `.env` and `.http_headers`
 * subtables folded into the server they belong to. A server is one entry however many
 * tables it spans. `bearerToken` is the raw value or `null`; judging it is the caller's job.
 */
export function parseCodexEntries(toml) {
  const drafts = new Map();
  const lines = toml.split(/\r?\n/);
  let server = null;
  let sub = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '' || line.startsWith('#')) continue;

    const header = /^\[([^[\]]+)\]\s*(#.*)?$/.exec(line);
    if (header) {
      const path = tomlPath(header[1]);
      if (path[0] === 'mcp_servers' && path.length >= 2 && path[1] !== '') {
        server = path[1];
        sub = path.length >= 3 ? path.slice(2).join('.') : null;
        if (!drafts.has(server)) {
          drafts.set(server, { key: server, url: null, command: null, args: [], env: {}, headers: {}, bearerToken: null, enabled: true });
        }
      } else {
        server = null;
        sub = null;
      }
      continue;
    }
    if (line.startsWith('[')) {
      // `[[array.of.tables]]`: never an MCP server.
      server = null;
      continue;
    }
    if (server === null) continue;

    const assignment = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const name = assignment[1] ?? assignment[2] ?? assignment[3] ?? '';
    const { value, next } = tomlValue(lines, index, assignment[4] ?? '');
    index = next;
    const draft = drafts.get(server);

    if (sub === 'env') {
      draft.env[name] = tomlStrings(value)[0] ?? '';
      continue;
    }
    if (sub === 'http_headers') {
      draft.headers[name] = tomlStrings(value)[0] ?? '';
      continue;
    }
    if (sub !== null) continue;

    switch (name) {
      case 'url':
        draft.url = tomlStrings(value)[0] ?? null;
        break;
      case 'command':
        draft.command = tomlStrings(value)[0] ?? null;
        break;
      case 'args':
        draft.args = tomlStrings(value);
        break;
      case 'env':
        Object.assign(draft.env, tomlInlineTable(value));
        break;
      case 'http_headers':
        Object.assign(draft.headers, tomlInlineTable(value));
        break;
      case 'bearer_token':
        draft.bearerToken = tomlStrings(value)[0] ?? null;
        break;
      case 'enabled':
        draft.enabled = !/^false\b/.test(value.trim());
        break;
      default:
        // `bearer_token_env_var`, `env_vars`, `env_http_headers` name variables, not secrets.
        break;
    }
  }
  return [...drafts.values()];
}
