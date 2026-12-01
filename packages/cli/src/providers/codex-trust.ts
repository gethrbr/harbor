// The Codex trust handshake: the half of the install that decides whether the
// hooks actually run.
//
// A freshly written hook is `trustStatus: "untrusted"` and Codex will not run
// it until `[hooks.state."<key>"].trusted_hash` is stamped into `config.toml`.
// The hash is Codex's, so the installer asks: `codex app-server` -> `hooks/list`
// returns each hook's `key` and `currentHash` (what we stamp) plus `enabled`
// and `trustStatus` (what we assert). This is a separate module from `codex.ts`,
// whose string transforms and locked writes are testable without a `codex`
// binary. A failed trust step must be visible: `verify()` returns a reason
// rather than throwing, and `init` and `doctor` print it.

import { spawn } from 'node:child_process';
import { constants, realpathSync } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { readIfExists } from '../lock.js';
import { isOurHookCommand, resolveCodexPaths } from './codex.js';
import type { ConfigFault } from './config-fault.js';
import { whichOnPath } from './detect.js';

/** Ceiling for the whole `initialize` → `hooks/list` round-trip. */
const PROBE_TIMEOUT_MS = 15_000;

/** One entry of Codex's `hooks/list` response (the fields we consume). */
export interface CodexHookMetadata {
  readonly key: string;
  readonly eventName: string;
  readonly command: string | null;
  readonly sourcePath: string;
  readonly enabled: boolean;
  readonly currentHash: string;
  readonly trustStatus: 'managed' | 'untrusted' | 'trusted' | 'modified';
}

export interface CodexHooksListResult {
  readonly hooks: readonly CodexHookMetadata[];
  readonly warnings: readonly string[];
}

/**
 * Who is running the probe, and in what environment.
 *
 * The binary, child environment and client identity travel together so one
 * implementation of the wire protocol can serve hosts that differ only in
 * environment (for example one that resolves the binary itself and filters the
 * child env). `env` is copied before use, never mutated in place.
 */
export interface CodexProbeHost {
  /** Executable to spawn. */
  readonly binary: string;
  /** Complete child environment. */
  readonly env: NodeJS.ProcessEnv;
  /** `clientInfo` for the `initialize` handshake - what Codex logs us as. */
  readonly client: { readonly name: string; readonly title: string; readonly version: string };
}

/**
 * The CLI's own host.
 *
 * The binary is resolved by PATH, because a CLI runs in the user's own shell
 * and PATH is the one that would start `codex` anyway.
 *
 * If PATH has none, the `codex` shipped by an OpenAI editor extension or app is
 * used (`bundledCodexBinary`): a person who runs Codex only there has
 * `~/.codex` but no `codex` command, and hooks that are never trusted never run.
 * `appDirs` goes to `bundledCodexBinary`, so a test can keep this machine's own
 * apps out of it.
 */
export async function cliHost(
  home?: string,
  opts: { readonly appDirs?: readonly string[] } = {}
): Promise<CodexProbeHost> {
  const onPath = (await whichOnPath('codex')) !== null;
  return {
    binary: onPath ? 'codex' : ((await bundledCodexBinary(home, opts)) ?? 'codex'),
    env: process.env,
    client: { name: 'harbor-cli', title: 'harbor', version: '1.0.0' },
  };
}

/** The editors whose extensions folder can hold OpenAI's Codex extension. */
const EDITOR_DIRS = ['.vscode', '.vscode-insiders', '.cursor', '.windsurf'] as const;

/** The macOS apps that carry `codex` at `Contents/Resources/codex`. */
const MAC_APPS = ['ChatGPT.app', 'Codex.app'] as const;

/** The token in the extension's `bin/<platform>` folder name for each CPU. */
const ARCH_TOKEN: Partial<Record<NodeJS.Architecture, string>> = {
  arm64: 'aarch64',
  x64: 'x86_64',
};

/**
 * The `codex` an OpenAI app or editor extension ships, the newest install, or
 * `null`. Looks in:
 *   - the VS Code extension (`openai.chatgpt-<version>`) at `bin/<platform>/codex`;
 *   - the ChatGPT app on macOS, `/Applications/ChatGPT.app/Contents/Resources/codex`.
 * An extension folder for this CPU is preferred when it carries more than one.
 *
 * `appDirs` is where the macOS apps are looked for, so a test can name its own.
 */
export async function bundledCodexBinary(
  home: string = homedir(),
  opts: {
    readonly platform?: NodeJS.Platform;
    readonly arch?: NodeJS.Architecture;
    readonly appDirs?: readonly string[];
  } = {}
): Promise<string | null> {
  const platform = opts.platform ?? process.platform;
  const exe = platform === 'win32' ? 'codex.exe' : 'codex';
  const token = ARCH_TOKEN[opts.arch ?? process.arch];
  const found: { path: string; mtimeMs: number; native: boolean }[] = [];
  const consider = async (path: string, native: boolean): Promise<void> => {
    try {
      await access(path, constants.X_OK);
      found.push({ path, mtimeMs: (await stat(path)).mtimeMs, native });
    } catch {
      // Not there, or not executable: not a candidate.
    }
  };
  for (const editor of EDITOR_DIRS) {
    const extensions = join(home, editor, 'extensions');
    for (const name of await listDir(extensions)) {
      if (!name.startsWith('openai.chatgpt-')) continue;
      const bin = join(extensions, name, 'bin');
      for (const target of await listDir(bin)) {
        await consider(join(bin, target, exe), token !== undefined && target.includes(token));
      }
    }
  }
  const appDirs =
    opts.appDirs ?? (platform === 'darwin' ? ['/Applications', join(home, 'Applications')] : []);
  for (const dir of appDirs) {
    for (const app of MAC_APPS) await consider(join(dir, app, 'Contents', 'Resources', 'codex'), true);
  }
  found.sort((a, b) => Number(b.native) - Number(a.native) || b.mtimeMs - a.mtimeMs);
  return found[0]?.path ?? null;
}

/** A directory's entry names, or none when it is missing or unreadable. */
async function listDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

function toHookMetadata(raw: unknown): CodexHookMetadata | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const key = asString(o.key);
  if (key === '') return null;
  return {
    key,
    eventName: asString(o.eventName),
    command: typeof o.command === 'string' ? o.command : null,
    sourcePath: asString(o.sourcePath),
    enabled: o.enabled === true,
    currentHash: asString(o.currentHash),
    trustStatus: asString(o.trustStatus) as CodexHookMetadata['trustStatus'],
  };
}

/**
 * Ask a short-lived `codex app-server` which hooks it sees for `cwd`.
 *
 * The wire is newline-delimited JSON-RPC-like: `{id, method, params}` with no
 * `"jsonrpc"` field. The handshake is `initialize`, the `initialized`
 * notification, then the real request. `host` defaults to the CLI's own.
 *
 * Rejects on a missing binary or timeout; callers treat that as "self-test
 * unavailable", never as an install failure.
 */
export async function listCodexHooks(opts: {
  readonly cwd: string;
  readonly home?: string;
  readonly host?: CodexProbeHost;
}): Promise<CodexHooksListResult> {
  const host = opts.host ?? (await cliHost(opts.home));
  const env: NodeJS.ProcessEnv = { ...host.env };
  if (opts.home !== undefined) {
    env.CODEX_HOME = resolveCodexPaths(opts.home).codexDir;
  }

  return await new Promise<CodexHooksListResult>((resolve, reject) => {
    const child = spawn(host.binary, ['app-server'], {
      cwd: opts.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    let buffer = '';
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      fn();
    };

    const timer = setTimeout(
      () => finish(() => reject(new Error('codex app-server timed out listing hooks'))),
      PROBE_TIMEOUT_MS
    );

    child.on('error', (err) =>
      finish(() =>
        reject(
          (err as NodeJS.ErrnoException).code === 'ENOENT'
            ? new Error('no `codex` on PATH')
            : err
        )
      )
    );
    child.on('exit', (code) =>
      finish(() =>
        reject(new Error(`codex app-server exited early (code ${code ?? 'null'})`))
      )
    );
    // A `codex` that stops reading (exits at once, or closes its input) fails our
    // next write with EPIPE, which would crash `init` if unheard. 'exit' or the
    // timer settles the probe with the reason, so the write error is ignored.
    child.stdin.on('error', () => {});

    const send = (id: number, method: string, params: unknown): void => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (line === '') continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // Not a protocol line (banner, log) - ignore.
        }
        if (msg.id === 1) {
          child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
          send(2, 'hooks/list', { cwds: [opts.cwd] });
          continue;
        }
        if (msg.id !== 2) continue;
        if (msg.error !== undefined) {
          const detail = JSON.stringify(msg.error);
          finish(() => reject(new Error(`codex hooks/list failed: ${detail}`)));
          return;
        }
        const result = msg.result as Record<string, unknown> | undefined;
        const entries = Array.isArray(result?.data) ? (result?.data as unknown[]) : [];
        const hooks: CodexHookMetadata[] = [];
        const warnings: string[] = [];
        for (const entry of entries) {
          if (entry === null || typeof entry !== 'object') continue;
          const e = entry as Record<string, unknown>;
          for (const h of Array.isArray(e.hooks) ? e.hooks : []) {
            const parsed = toHookMetadata(h);
            if (parsed !== null) hooks.push(parsed);
          }
          for (const w of Array.isArray(e.warnings) ? e.warnings : []) {
            if (typeof w === 'string') warnings.push(w);
          }
        }
        finish(() => resolve({ hooks, warnings }));
        return;
      }
    });

    send(1, 'initialize', {
      clientInfo: host.client,
      capabilities: { experimentalApi: true },
    });
  });
}

/** Ceiling for `codex features list`, which loads the config and nothing else. */
const CONFIG_CHECK_TIMEOUT_MS = 10_000;

/**
 * A `config.toml` Codex cannot parse, as a preflight fault. Without this,
 * `init` would append its tables to a file Codex refuses whole and report
 * success while neither the MCP entry nor a hook loads.
 *
 * Codex is the parser: this package has no TOML parser (`codex.ts` splices
 * tables by header), and a second opinion could refuse files Codex reads fine.
 * `codex features list` loads the config and writes nothing; a broken file
 * exits 1 with `TOML parse error`. Fails open: no file, no `codex` to ask, a timeout, or an error that is not a
 * TOML parse error in this file gives no fault.
 */
export async function codexConfigFaults(
  opts: { readonly home?: string; readonly host?: CodexProbeHost } = {}
): Promise<readonly ConfigFault[]> {
  const paths = resolveCodexPaths(opts.home);
  if ((await readIfExists(paths.configTomlPath).catch(() => '')).trim() === '') return [];
  const host = opts.host ?? (await cliHost(opts.home));
  const said = await new Promise<string | null>((done) => {
    let out = '';
    const child = spawn(host.binary, ['features', 'list'], {
      // A neutral folder: Codex also reads a trusted project's own `.codex/config.toml`.
      cwd: tmpdir(),
      env: { ...host.env, CODEX_HOME: paths.codexDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      done(null);
    }, CONFIG_CHECK_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.on('error', () => {
      clearTimeout(timer);
      done(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done(code === 0 ? null : out);
    });
  });
  if (said === null || !said.includes('TOML parse error')) return [];
  const where = [paths.configTomlPath, canonicalPath(paths.configTomlPath)]
    .map((path) => new RegExp(`${escapeRegExp(path)}:(\\d+):(\\d+): (.+)`).exec(said))
    .find((match) => match !== null);
  if (where === undefined || where === null) return [];
  return [
    {
      path: paths.configTomlPath,
      detail: `Codex cannot parse it (line ${where[1]}, column ${where[2]}: ${where[3]!.trim()}), so it would load neither Harbor's MCP entry nor its hooks`,
    },
  ];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface TrustResult {
  /** Hooks Codex confirms as registered, enabled AND trusted. */
  readonly verified: number;
  /**
   * Why the self-test could not run - no `codex` on PATH, a timeout. The hooks
   * are on disk either way; they are just not yet trusted, so they do not run.
   * `null` when the probe completed, whatever it found.
   */
  readonly skippedReason: string | null;
}

/** `realpath`, or the resolved path itself when the file is not there. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * One of Harbor's hooks in the user's own `hooks.json`, as `hooks/list` reports it.
 * The file is compared through `realpath`; see `stampAndVerify` for why the name
 * alone is not enough.
 */
function isOwnHarborHook(h: CodexHookMetadata, ownHooksJson: string): boolean {
  return isOurHookCommand(h.command) && canonicalPath(h.sourcePath) === canonicalPath(ownHooksJson);
}

/** Codex's own verdict on Harbor's hooks, or why it could not be asked. */
export type CodexTrustAnswer =
  | { readonly trusted: number; readonly changed: number; readonly untrusted: number }
  | { readonly unavailable: string };

/**
 * Ask Codex itself how it judges Harbor's hooks in the user's `hooks.json`.
 *
 * For when Harbor's own reading says a stamp does not match. `codexHookHash`
 * copies Codex's private hash; if a Codex release changes it, every stamp would
 * read "changed" while Codex still runs the hooks. So a "changed" reading is
 * confirmed with Codex before `doctor` reports it. A hook with no stamp needs no
 * confirmation.
 */
export async function askCodexHookTrust(opts: {
  readonly probeCwd: string;
  readonly home?: string;
  readonly host?: CodexProbeHost;
}): Promise<CodexTrustAnswer> {
  const { resolveCodexPaths: paths } = await import('./codex.js');
  const ownHooksJson = paths(opts.home).hooksJsonPath;
  try {
    const listed = await listCodexHooks({ cwd: opts.probeCwd, home: opts.home, host: opts.host });
    const ours = listed.hooks.filter((h) => isOwnHarborHook(h, ownHooksJson));
    const count = (...states: CodexHookMetadata['trustStatus'][]): number =>
      ours.filter((h) => states.includes(h.trustStatus)).length;
    return {
      trusted: count('trusted', 'managed'),
      changed: count('modified'),
      untrusted: count('untrusted'),
    };
  } catch (err) {
    return { unavailable: (err as Error).message };
  }
}

/**
 * Stamp trust for whatever Codex says it registered, then re-read through Codex
 * so the reported count is what it will honour rather than what we intended.
 *
 * Stamps against the path Codex itself reports: it resolves symlinks, so under
 * a symlinked home our string and its string name the same file differently.
 * Only hooks listed from the user's own `hooks.json` are ours: inside a trusted
 * repo `hooks/list` also returns the repo's `.codex/hooks.json`, and a command
 * that merely ends in a Harbor hook name is the repo's. The file is compared
 * through `realpath`.
 */
export async function stampAndVerify(opts: {
  readonly probeCwd: string;
  readonly home?: string;
  readonly host?: CodexProbeHost;
}): Promise<TrustResult> {
  const { stampHookTrust, resolveCodexPaths: paths } = await import('./codex.js');
  const ownHooksJson = paths(opts.home).hooksJsonPath;
  const isOurs = (h: CodexHookMetadata): boolean => isOwnHarborHook(h, ownHooksJson);
  try {
    const listed = await listCodexHooks({
      cwd: opts.probeCwd,
      home: opts.home,
      host: opts.host,
    });
    const ours = listed.hooks.filter(isOurs);
    const identities = ours.map((h) => ({ key: h.key, currentHash: h.currentHash }));
    const stampPath = ours[0]?.sourcePath ?? ownHooksJson;
    await stampHookTrust({ identities, hooksJsonPath: stampPath, home: opts.home });

    const after = await listCodexHooks({
      cwd: opts.probeCwd,
      home: opts.home,
      host: opts.host,
    });
    const verified = after.hooks.filter(
      (h) => isOurs(h) && h.enabled && h.trustStatus === 'trusted'
    ).length;
    return { verified, skippedReason: null };
  } catch (err) {
    return { verified: 0, skippedReason: (err as Error).message };
  }
}

