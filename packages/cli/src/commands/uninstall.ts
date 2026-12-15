// `harbor uninstall`: take Harbor off this machine, and say what stayed.
//
// `init` installs the hooks as hardlinks to the binary, so `npm uninstall -g
// harborloop` alone would leave the hooks firing with a live bearer. This is the
// inverse of `init`: it removes the hook registrations, the MCP entries,
// `~/.harbor`, and what the retired sync left (`retire-sync.ts`). It does not
// touch the workspace or anybody's access.
//
// Each teardown step is independently fallible and none may stop the others.
// Failures are carried in the result and printed by name. Safe to run twice:
// removers no-op on files that are missing or carry nothing of ours.

import { readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { systemCommandDeps } from '../harbor-command.js';
import { gitRoot } from '../origin.js';
import { REPO_MARKER_PATH } from '../legacy-repo-files.js';
import { npmProgram, PACKAGE } from './update.js';
import { restoreOriginalModes } from '../file-modes.js';
import { displayPath, harborDir } from '../paths.js';
import { retireSync, type RetireSyncResult, type Runner } from '../retire-sync.js';
import * as claude from '../providers/claude.js';
import * as codex from '../providers/codex.js';
import * as copilot from '../providers/copilot.js';
import * as cursor from '../providers/cursor.js';
import * as antigravity from '../providers/antigravity.js';
import * as gemini from '../providers/gemini.js';
import { resolveGeminiPaths } from '../providers/gemini-paths.js';
import * as opencode from '../providers/opencode.js';
import type { ConfigFault } from '../providers/config-fault.js';
import { AGENT_LABEL } from '../providers/surfaces.js';
import type { AgentId } from '../providers/detect.js';
import { readIfExists } from '../lock.js';
import { renderRevocations, revokeOnServer, type Revocation } from '../revoke.js';
import {
  findEnabledCodexPlugin,
  findInstalledCursorPlugin,
  harborPluginSetting,
  pluginAgentName,
  pluginRemoveCommand,
  type PluginAgent,
} from '../plugin.js';
import { UNINSTALL_CLOSING } from '../edition-words.js';

/** What happened to one file's worth of our configuration. */
export type TeardownState =
  /** Ours was there and is gone. */
  | 'removed'
  /** Nothing of ours was in that file, or the file is not there at all. */
  | 'absent'
  /** We could not read or rewrite it. The reason is on the row. */
  | 'failed';

export interface AgentTeardown {
  readonly agent: AgentId;
  readonly hooks: TeardownState;
  readonly hooksPath: string;
  readonly mcp: TeardownState;
  readonly mcpPath: string;
  /** Set on any `failed`, and printed verbatim. */
  readonly error: string | null;
}

export interface UninstallResult {
  readonly agents: readonly AgentTeardown[];
  /** What the retired background sync left, taken back before `~/.harbor` goes. */
  readonly retired: RetireSyncResult;
  readonly harborHome: {
    readonly path: string;
    readonly existed: boolean;
    readonly removed: boolean;
    /** Why it was kept. Null unless `removed` is false and `existed` is true. */
    readonly keptBecause: string | null;
    /**
     * The local app's folders (`local/` holds its database and the rules,
     * `server/` its code) that were kept inside it. Empty when there is no
     * local app here.
     */
    readonly keptApp: readonly string[];
    /**
     * The saved copies of people's files from before Harbor changed them
     * (`versions/`, `app/undo`), kept so a change can still be undone. Empty
     * with `--purge`, or when there are none.
     */
    readonly keptCopies: readonly string[];
    /** Names in the folder Harbor did not make, left where they are. */
    readonly leftAlone: readonly string[];
  };
  /**
   * Harbor's plugins still enabled, per agent, with the key each is enabled
   * under. Reported, never removed: the agent owns its plugins, and without
   * `~/.harbor` a plugin's hooks run nothing.
   */
  readonly plugins: readonly { readonly agent: PluginAgent; readonly key: string }[];
  /** #8 - what Harbor's server said about each credential, asked before deleting. */
  readonly revocations: readonly Revocation[];
  /**
   * Where npm's global `harborloop` lives, the package behind the `harbor`
   * command, or null when there is none. Reported with the command that removes
   * it, never removed here: see {@link findGlobalPackage}.
   */
  readonly globalPackage: string | null;
  /**
   * The git root of the folder this ran in, when it carries the files
   * `harbor init --repo` wrote for cloud agents, or null. Reported, never
   * removed: they are the repo's committed files.
   */
  readonly cloudAgentRepo: string | null;
}

/** Run a command and capture stdout, or null when it could not run or exited non-zero. */
export type Capture = (command: string, args: readonly string[]) => Promise<string | null>;

export interface UninstallOptions {
  /** Test seam for `~`. Every agent path and the repo list hang off it. */
  readonly home?: string;
  readonly fetchImpl?: typeof fetch;
  /** Test seam for the old job's `launchctl` / `systemctl` commands. */
  readonly run?: Runner;
  /** Test seam for `npm root -g`, which finds the global `harbor` command. */
  readonly capture?: Capture;
  readonly platform?: NodeJS.Platform;
  /** The folder it ran in. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Also delete the saved copies of files from before Harbor changed them (`--purge`). */
  readonly purge?: boolean;
}

/** Did this command take anything off the machine? Drives the headline. */
export function removedAnything(result: UninstallResult): boolean {
  return (
    result.harborHome.removed ||
    result.retired.job === 'removed' ||
    result.retired.removed.length > 0 ||
    result.retired.pointerLinesRemoved.length > 0 ||
    result.agents.some((a) => a.hooks === 'removed' || a.mcp === 'removed')
  );
}

/** Any step that could not finish. Drives the exit code. */
export function uninstallExitCode(result: UninstallResult): number {
  const failed = result.agents.some((a) => a.hooks === 'failed' || a.mcp === 'failed');
  if (failed) return 1;
  return result.harborHome.existed && !result.harborHome.removed ? 1 : 0;
}

/**
 * Would deleting this directory delete something that is not ours?
 *
 * **`HARBOR_HOME` is an environment variable, and this is the one command
 * that removes the whole directory it names.** Every other writer only ever
 * creates named files underneath it, so a mis-set value there costs a stray
 * folder; here it would cost whatever is inside. The two shapes worth refusing
 * outright are a filesystem root and the user's home itself.
 */
function refuseToClear(dir: string): string | null {
  if (dir.trim() === '') return 'it resolves to an empty path';
  const resolved = resolve(dir);
  if (dirname(resolved) === resolved) return 'it resolves to a filesystem root';
  const home = homedir();
  if (home !== '' && resolve(home) === resolved) {
    return 'it resolves to your home directory';
  }
  return null;
}

/**
 * A file we could not PARSE is not a file with nothing of ours in it.
 *
 * **Every `readInstalled*` in this codebase is tolerant by design** it
 * answers "nothing of ours" on bytes it cannot read, which is right for a
 * health check and wrong for a teardown. Uninstall would then skip the write,
 * report `absent`, and leave a machine that may still carry our entry while
 * printing a clean bill. Asking the provider's own preflight first is what
 * turns that silence into the one line the reader has to act on.
 */
function faultsByPath(faults: readonly ConfigFault[]): ReadonlyMap<string, string> {
  return new Map(faults.map((f) => [f.path, f.detail]));
}

/** One agent's two files, each removed only if it carries something of ours. */
async function tearDownClaude(home?: string): Promise<AgentTeardown> {
  const paths = claude.resolveClaudePaths(home);
  const row = {
    agent: 'claude' as const,
    hooksPath: paths.settingsPath,
    mcpPath: paths.mcpConfigPath,
  };
  try {
    const faults = faultsByPath(await claude.configFaults(home));
    if (faults.size > 0) return unreadable(row, faults);
    const settings = await readIfExists(paths.settingsPath);
    const hadHooks = claude.readInstalledHooks(settings).installed;
    if (hadHooks) await claude.uninstallHooks(home);

    const mcpConfig = await readIfExists(paths.mcpConfigPath);
    // Either scope of `~/.claude.json`: a repo's copy of the entry holds its own
    // bearer, and asking only the user scope left it live (`carriesOurMcpEntry`).
    const hadMcp =
      claude.carriesOurMcpEntry(mcpConfig) ||
      claude.hasOurMcpEntry(settings);
    if (hadMcp) await claude.uninstallMcpServer(home);

    return {
      ...row,
      hooks: hadHooks ? 'removed' : 'absent',
      mcp: hadMcp ? 'removed' : 'absent',
      error: null,
    };
  } catch (err) {
    return { ...row, hooks: 'failed', mcp: 'failed', error: messageOf(err) };
  }
}

async function tearDownCodex(home?: string): Promise<AgentTeardown> {
  const paths = codex.resolveCodexPaths(home);
  const row = {
    agent: 'codex' as const,
    hooksPath: paths.hooksJsonPath,
    mcpPath: paths.configTomlPath,
  };
  try {
    const faults = faultsByPath(await codex.configFaults(home));
    if (faults.size > 0) return unreadable(row, faults);

    const hadHooks = codex.hasHooks(await readIfExists(paths.hooksJsonPath));
    // Unconditional, unlike the others: `uninstallHooks` also strips the
    // TRUST STAMPS out of `config.toml`, and a machine can carry a stamp whose
    // registration is already gone. Leaving one behind is a `[hooks.state.…]`
    // table pointing at a file nothing will ever write again.
    await codex.uninstallHooks(home);

    const hadMcp = codex.hasMcpServer(await readIfExists(paths.configTomlPath));
    if (hadMcp) await codex.uninstallMcpServer(home);

    return {
      ...row,
      hooks: hadHooks ? 'removed' : 'absent',
      mcp: hadMcp ? 'removed' : 'absent',
      error: null,
    };
  } catch (err) {
    return { ...row, hooks: 'failed', mcp: 'failed', error: messageOf(err) };
  }
}

async function tearDownCursor(home?: string): Promise<AgentTeardown> {
  const paths = cursor.resolveCursorPaths(home);
  const row = {
    agent: 'cursor' as const,
    hooksPath: paths.hooksJsonPath,
    mcpPath: paths.mcpJsonPath,
  };
  try {
    const faults = faultsByPath(await cursor.configFaults(home));
    if (faults.size > 0) return unreadable(row, faults);

    const hadHooks = cursor.hasHooks(await readIfExists(paths.hooksJsonPath));
    if (hadHooks) await cursor.uninstallHooks(home);

    const hadMcp = cursor.hasMcpServer(await readIfExists(paths.mcpJsonPath));
    if (hadMcp) await cursor.uninstallMcpServer(home);

    return {
      ...row,
      hooks: hadHooks ? 'removed' : 'absent',
      mcp: hadMcp ? 'removed' : 'absent',
      error: null,
    };
  } catch (err) {
    return { ...row, hooks: 'failed', mcp: 'failed', error: messageOf(err) };
  }
}

/**
 * Copilot CLI: one file of ours to delete, one shared file to strip.
 *
 * Same `COPILOT_HOME` resolution as `init`, so a machine set up with the
 * variable exported is torn down in the directory it was set up in. Run without
 * it, the default directory is cleaned and the moved one is not: the same
 * caveat Codex has with `CODEX_HOME`.
 */
async function tearDownCopilot(home?: string): Promise<AgentTeardown> {
  const paths = copilot.resolveCopilotPaths(home);
  const row = {
    agent: 'copilot' as const,
    hooksPath: paths.hooksJsonPath,
    mcpPath: paths.mcpConfigPath,
  };
  try {
    const faults = faultsByPath(await copilot.configFaults(home));
    if (faults.size > 0) return unreadable(row, faults);

    const hadHooks = copilot.hasHooks(await readIfExists(paths.hooksJsonPath));
    if (hadHooks) await copilot.uninstallHooks(home);

    const hadMcp = copilot.hasMcpServer(await readIfExists(paths.mcpConfigPath));
    if (hadMcp) await copilot.uninstallMcpServer(home);

    return {
      ...row,
      hooks: hadHooks ? 'removed' : 'absent',
      mcp: hadMcp ? 'removed' : 'absent',
      error: null,
    };
  } catch (err) {
    return { ...row, hooks: 'failed', mcp: 'failed', error: messageOf(err) };
  }
}

/**
 * Gemini CLI: one file holds both halves, `settings.json`, under `GEMINI_CLI_HOME` when it
 * is set, as `init` resolved it. A file with comments is refused (`configFaults`) before
 * either half is touched, so the person's comments are never lost to a teardown.
 */
async function tearDownGemini(home?: string): Promise<AgentTeardown> {
  const { settingsFile } = resolveGeminiPaths(home);
  const row = { agent: 'gemini' as const, hooksPath: settingsFile, mcpPath: settingsFile };
  try {
    const existing = await readIfExists(settingsFile);
    const hadHooks = gemini.hasHooks(existing);
    const hadMcp = gemini.hasMcpServer(existing);
    if (!hadHooks && !hadMcp) return { ...row, hooks: 'absent', mcp: 'absent', error: null };
    const faults = faultsByPath(await gemini.configFaults(home));
    if (faults.size > 0) return unreadable(row, faults);
    if (hadHooks) await gemini.uninstallHooks(home);
    if (hadMcp) await gemini.uninstallMcpServer(home);
    return {
      ...row,
      hooks: hadHooks ? 'removed' : 'absent',
      mcp: hadMcp ? 'removed' : 'absent',
      error: null,
    };
  } catch (err) {
    return { ...row, hooks: 'failed', mcp: 'failed', error: messageOf(err) };
  }
}

/**
 * OpenCode: Harbor's own plugin file (`plugins/harbor.js`, deleted only when it is Harbor's)
 * and the `mcp.harbor` entry in whichever config file holds it, under the same
 * `OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME` resolution `init` used. A config file that
 * cannot be read is refused before either half is touched.
 */
async function tearDownOpenCode(home?: string): Promise<AgentTeardown> {
  const row = {
    agent: 'opencode' as const,
    hooksPath: opencode.pluginPath(home),
    mcpPath: await opencode.configPath(home),
  };
  try {
    const hadHooks = opencode.pluginInstalled(await opencode.readOpenCodePlugin(home));
    const hadMcp = opencode.hasMcpServer(await opencode.readOpenCodeConfig(home));
    if (!hadHooks && !hadMcp) return { ...row, hooks: 'absent', mcp: 'absent', error: null };
    const faults = faultsByPath(await opencode.configFaults(home));
    if (faults.size > 0) return unreadable(row, faults);
    if (hadHooks) await opencode.uninstallPlugin(home);
    if (hadMcp) await opencode.uninstallMcpServer(home);
    return {
      ...row,
      hooks: hadHooks ? 'removed' : 'absent',
      mcp: hadMcp ? 'removed' : 'absent',
      error: null,
    };
  } catch (err) {
    return { ...row, hooks: 'failed', mcp: 'failed', error: messageOf(err) };
  }
}

/**
 * Antigravity CLI: the `harbor` key of `~/.gemini/config/hooks.json` (every other named
 * hook stays) and the `harbor` entry of `mcp_config.json`. A file it cannot rewrite is refused
 * before either half is touched.
 */
async function tearDownAntigravity(home?: string): Promise<AgentTeardown> {
  const paths = antigravity.resolveAntigravityPaths(home);
  const row = { agent: 'antigravity' as const, hooksPath: paths.hooksFile, mcpPath: paths.mcpFile };
  try {
    const hadHooks = antigravity.hasHooks(await antigravity.readHooksFile(home));
    const hadMcp = antigravity.hasMcpServer(await antigravity.readMcpFile(home));
    if (!hadHooks && !hadMcp) return { ...row, hooks: 'absent', mcp: 'absent', error: null };
    const faults = faultsByPath(await antigravity.configFaults(home));
    if (faults.size > 0) return unreadable(row, faults);
    if (hadHooks) await antigravity.uninstallHooks(home);
    if (hadMcp) await antigravity.uninstallMcpServer(home);
    return {
      ...row,
      hooks: hadHooks ? 'removed' : 'absent',
      mcp: hadMcp ? 'removed' : 'absent',
      error: null,
    };
  } catch (err) {
    return { ...row, hooks: 'failed', mcp: 'failed', error: messageOf(err) };
  }
}

/**
 * The row for an agent whose config we could not read.
 *
 * Both halves are marked failed even when only one file is at fault: they
 * live in the same agent and the reader's next action is the same either way,
 * and a row saying *hooks removed, MCP unreadable* leads them to believe the
 * first half while the second is the one holding a live bearer.
 */
function unreadable(
  row: { agent: AgentId; hooksPath: string; mcpPath: string },
  faults: ReadonlyMap<string, string>
): AgentTeardown {
  const detail = [...faults]
    .map(([path, reason]) => `${displayPath(path)} (${reason})`)
    .join('; ');
  return { ...row, hooks: 'failed', mcp: 'failed', error: detail };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Remove Harbor from this machine.
 *
 * Order matters once: the scheduler goes FIRST, because it is the one thing
 * that could rewrite the files we are about to clean while we are cleaning
 * them. Everything after it is a local read-modify-write under the same
 * cross-process lock every other writer takes.
 */
export async function runUninstall(opts: UninstallOptions = {}): Promise<UninstallResult> {
  /**
   * Also read before, and for a subtler reason. Every config write below
   * takes a cross-process lock, and `lockPathFor` creates `~/.harbor/locks/` to
   * put it in - so by the time the directory is cleared it EXISTS again, on a
   * machine that had nothing. Asking afterwards made a second `uninstall` in a
   * row print *"~/.harbor deleted"* over a directory this command had just
   * created itself.
   */
  const harborHomeExisted = await pathExists(harborDir());

  /**
   * #8 - cancel this machine's credentials on the server, and before anything
   * is removed: `auth.json` and the agent configs are where they name
   * themselves. Best effort; the teardown below runs whatever it answers.
   */
  const revocations = await revokeOnServer({ home: opts.home, fetchImpl: opts.fetchImpl });

  /**
   * Before `~/.harbor` is cleared: the checkouts the old sync wrote into are
   * listed in `repos.json`, which lives there. Never throws.
   */
  const retired = await retireSync({
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.run === undefined ? {} : { run: opts.run }),
  });

  // Every agent, whatever is installed today. An agent uninstalled since
  // `harbor init` ran still has our hooks and our bearer in its config, and
  // "we only clean the agents you still have" is how a credential is left
  // behind. Every remover no-ops on a file with nothing of ours in it.
  const agents = [
    await tearDownClaude(opts.home),
    await tearDownCodex(opts.home),
    await tearDownCursor(opts.home),
    await tearDownCopilot(opts.home),
    await tearDownGemini(opts.home),
    await tearDownOpenCode(opts.home),
    await tearDownAntigravity(opts.home),
  ];

  // After the teardown's own writes, which land each file at 0600 again, and
  // before `~/.harbor` goes, because the record lives there (`file-modes.ts`).
  // Only the files of an agent whose teardown came back clean: one that failed may
  // still hold Harbor's bearer, and it stays 0600.
  await restoreOriginalModes(
    new Set(
      agents
        .filter((row) => row.error === null)
        .flatMap((row) => [row.hooksPath, row.mcpPath])
    )
  );

  const harborHome = await clearHarborHome(harborHomeExisted, opts.purge === true);

  const settings = await readIfExists(
    claude.resolveClaudePaths(opts.home).settingsPath
  ).catch(() => '');
  const claudePlugin = harborPluginSetting(settings);
  const codexPlugin = findEnabledCodexPlugin(
    await readIfExists(codex.resolveCodexPaths(opts.home).configTomlPath).catch(() => '')
  );
  const cursorPlugin = await findInstalledCursorPlugin(opts.home);
  const plugins = [
    ...(claudePlugin?.enabled === true ? [{ agent: 'claude' as const, key: claudePlugin.key }] : []),
    ...(codexPlugin !== null ? [{ agent: 'codex' as const, key: codexPlugin }] : []),
    ...(cursorPlugin !== null ? [{ agent: 'cursor' as const, key: cursorPlugin }] : []),
  ];

  const system = systemCommandDeps('');
  const globalPackage = await findGlobalPackage(
    opts.capture ?? system.capture,
    opts.platform ?? system.platform
  );
  const cloudAgentRepo = await findCloudAgentRepo(opts.cwd ?? process.cwd());

  return {
    agents,
    retired,
    harborHome,
    plugins,
    revocations,
    globalPackage,
    cloudAgentRepo,
  };
}

/**
 * npm's global `harborloop`, which is where the `harbor` command comes from.
 *
 * `init` offers to install it (`harbor-command.ts`), so it must be named or a
 * `harbor` stays on PATH. Named, not removed: this process is that package, and
 * Windows refuses to delete a running executable. The person runs the printed
 * command after this one exits.
 *
 * Asked of npm rather than derived from PATH (as `update.ts` does): the global
 * prefix moves with nvm, Homebrew and `npm config set prefix`.
 */
export async function findGlobalPackage(
  capture: Capture,
  platform: NodeJS.Platform
): Promise<string | null> {
  const root = (await capture(npmProgram(platform), ['root', '-g']))?.trim();
  if (root === undefined || root === '') return null;
  const dir = join(root, PACKAGE);
  return (await pathExists(join(dir, 'package.json'))) ? dir : null;
}

/**
 * The repo this ran in, if `harbor init --repo` wired it for cloud agents.
 *
 * Those files are committed, so they belong to the repo and this command does not
 * edit them. They do nothing on a laptop (the launcher stands down without
 * the key it reads), but a person leaving Harbor should hear they exist.
 */
async function findCloudAgentRepo(cwd: string): Promise<string | null> {
  const root = gitRoot(cwd);
  if (root === null) return null;
  return (await pathExists(join(root, REPO_MARKER_PATH))) ? root : null;
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  );
}

/**
 * The native local app lives inside the CLI's folder: `local/` is its
 * database and the rules, `server/` its code. Uninstalling the CLI keeps
 * both, so the rules survive and `harbor local` starts the app again.
 */
const LOCAL_APP_DIRS: readonly string[] = ['local', 'server'];

/**
 * Every name Harbor itself makes at the top of its folder. Uninstall removes
 * these and nothing else: `HARBOR_HOME` can name a folder that also holds the
 * person's own files, and a name not on this list is left where it is (and
 * reported), never deleted. A name Harbor adds later and forgets here costs a
 * stray file, not somebody's work.
 */
const HARBOR_NAMES: ReadonlySet<string> = new Set([
  'action-asked.json',
  'action-rules.json',
  'action-shadow',
  'action-shadow.jsonl',
  'action-shadow.on',
  'allow-once.json',
  'app',
  'auth.json',
  'bin',
  'cache',
  'capture',
  'cli-release.json',
  'cli-sessions',
  'cursor-note-told',
  'daemon.json',
  'daemon.log',
  'daily-at',
  'daily-at.lock',
  'guardrail-fires.jsonl',
  'guardrail-fires.sending.jsonl',
  'guardrails-announced.json',
  'guardrails-refreshed-at',
  'guardrails.json',
  'guardrails.synced.json',
  'handoff',
  'hidden-projects.json',
  'install-secret',
  'install.json',
  'locks',
  'machine.json',
  'off-repos-noticed.json',
  'opencode',
  'original-modes.json',
  'origins-refreshed-at',
  'recall-outcomes.jsonl',
  'recall-stall.json',
  'refresh-refused.json',
  'refusals.json',
  'repos.json',
  'session-row',
  'sessions-seen',
  'sync-retired.json',
  'synced-origins.json',
  'synced-origins.last-good.json',
  'telemetry.json',
  'toolcontext',
  'versions',
]);

/**
 * Files only Harbor writes: a custom `HARBOR_HOME` holding none of them is not a
 * Harbor folder, and uninstall changes nothing in it.
 */
const HARBOR_MARKERS: readonly string[] = [
  'auth.json',
  'machine.json',
  'install.json',
  'cli-release.json',
  'telemetry.json',
  'repos.json',
  'synced-origins.json',
  'install-secret',
  'guardrails.synced.json',
  join('local', 'harbor.env'),
];

/**
 * The copies of people's files from before Harbor changed them: every kept
 * version, and the undo records of the app. They are the only way back for a
 * file outside git, so uninstall keeps them unless asked to purge.
 */
const SAVED_COPIES: readonly (readonly string[])[] = [['versions'], ['app', 'undo']];

async function looksLikeHarborHome(path: string): Promise<boolean> {
  // The default `~/.harbor` is Harbor's by its name; only a moved one must prove it.
  if (resolve(path) === resolve(join(homedir(), '.harbor'))) return true;
  for (const marker of HARBOR_MARKERS) if (await pathExists(join(path, marker))) return true;
  return false;
}

async function clearHarborHome(
  existed: boolean,
  purge: boolean
): Promise<UninstallResult['harborHome']> {
  const path = harborDir();
  const kept = (keptBecause: string): UninstallResult['harborHome'] => ({
    path,
    existed,
    removed: false,
    keptBecause,
    keptApp: [],
    keptCopies: [],
    leftAlone: [],
  });
  const refusal = refuseToClear(path);
  if (refusal !== null) return kept(refusal);
  // A folder this command made itself (its lock folder) needs no proof.
  if (existed && !(await looksLikeHarborHome(path))) {
    return kept(
      'it does not look like a Harbor folder (none of the files Harbor writes are in it), so Harbor changed nothing there. Check HARBOR_HOME'
    );
  }
  try {
    const keptApp: string[] = [];
    const leftAlone: string[] = [];
    const keepApp = await pathExists(join(path, 'local'));
    const copies = purge ? [] : SAVED_COPIES;
    const keptCopies: string[] = [];
    for (const parts of copies) if (await pathExists(join(path, ...parts))) keptCopies.push(join(path, ...parts));
    const names = (await readdir(path).catch(() => [] as string[])).sort();
    for (const name of names) {
      if (keepApp && LOCAL_APP_DIRS.includes(name)) {
        keptApp.push(name);
        continue;
      }
      if (!HARBOR_NAMES.has(name)) {
        leftAlone.push(name);
        continue;
      }
      const saved = copies.filter((parts) => parts[0] === name);
      if (saved.length === 0) {
        await rm(join(path, name), { recursive: true, force: true });
        continue;
      }
      // Keep the saved copies, and clear the rest of the folder they are in.
      if (saved.some((parts) => parts.length === 1)) continue;
      const keepInside = new Set(saved.map((parts) => parts[1]));
      for (const inner of await readdir(join(path, name)).catch(() => [] as string[])) {
        if (!keepInside.has(inner)) await rm(join(path, name, inner), { recursive: true, force: true });
      }
      if ((await readdir(join(path, name)).catch(() => [])).length === 0) await rm(join(path, name), { recursive: true });
    }
    // The folder itself goes only when nothing is left in it.
    if ((await readdir(path).catch(() => ['?'])).length === 0) await rm(path, { recursive: true, force: true });
    return { path, existed, removed: existed, keptBecause: null, keptApp, keptCopies, leftAlone };
  } catch (err) {
    return kept(messageOf(err));
  }
}

// ─── Render ────────────────────────────────────────────────────────────

function agentLine(row: AgentTeardown): string | null {
  const label = AGENT_LABEL[row.agent].padEnd(10);
  if (row.error !== null) {
    return `  ${label} could not be cleaned: ${row.error}`;
  }
  const removed: string[] = [];
  if (row.hooks === 'removed') removed.push(`hooks from ${displayPath(row.hooksPath)}`);
  if (row.mcp === 'removed') removed.push(`the MCP entry from ${displayPath(row.mcpPath)}`);
  // Nothing of ours was there. Printing a row per agent nobody uses turns a
  // four-line answer into a twelve-line one.
  if (removed.length === 0) return null;
  return `  ${label} removed ${removed.join(' and ')}`;
}

/**
 * What came off, and what did not.
 *
 * The second half matters: saying "removed Harbor" over a machine that still
 * holds a file the old sync wrote and a person since edited would be false
 * completeness, so each such file is named.
 */
export function renderUninstall(result: UninstallResult): string {
  const lines: string[] = [];
  const anything = removedAnything(result);

  lines.push(
    anything
      ? 'Removed Harbor from this machine.'
      : 'Nothing of Harbor’s was left on this machine.'
  );
  // The blank line separates a headline from ROWS. A second run has none, and
  // an empty gap under a headline reads as output that failed to print.
  if (anything) lines.push('');

  for (const row of result.agents) {
    const line = agentLine(row);
    if (line !== null) lines.push(line);
  }

  const synced = result.retired.removed.length + result.retired.pointerLinesRemoved.length;
  if (result.retired.job === 'removed' || synced > 0) {
    const parts = [
      ...(result.retired.job === 'removed' ? ['its background job'] : []),
      ...(synced > 0 ? [`${synced} file${synced === 1 ? '' : 's'} it wrote`] : []),
    ];
    lines.push(`  old sync   ${parts.join(' and ')} removed`);
  }
  // Printed verbatim: a person has to paste them.
  for (const argv of result.retired.manual) {
    lines.push(`  old sync   could not unload its job. Run: ${argv.join(' ')}`);
  }

  if (result.harborHome.removed && result.harborHome.keptApp.length > 0) {
    const home = displayPath(result.harborHome.path);
    lines.push(`  state      ${home} deleted, except the local app and your rules (${home}/local)`);
    lines.push(`             to delete those too: harbor local stop, then remove ${home}`);
  } else if (
    result.harborHome.removed &&
    result.harborHome.keptCopies.length === 0 &&
    result.harborHome.leftAlone.length === 0
  ) {
    lines.push(`  state      ${displayPath(result.harborHome.path)} deleted`);
  } else if (result.harborHome.removed) {
    lines.push(`  state      Harbor's files in ${displayPath(result.harborHome.path)} deleted`);
  } else if (result.harborHome.existed) {
    lines.push(
      `  state      ${displayPath(result.harborHome.path)} KEPT: ${result.harborHome.keptBecause ?? 'unknown reason'}`
    );
  }

  if (result.harborHome.keptCopies.length > 0) {
    lines.push('  copies     kept the copies of your files from before Harbor changed them, so you can still put them back:');
    for (const copy of result.harborHome.keptCopies) lines.push(`             ${displayPath(copy)}`);
    lines.push('             to delete them too: harbor uninstall --purge');
  }
  const unknown = result.harborHome.leftAlone.length;
  if (unknown > 0) {
    lines.push(
      `  other      left ${unknown} item${unknown === 1 ? '' : 's'} Harbor did not make in ${displayPath(result.harborHome.path)}: ${result.harborHome.leftAlone.join(', ')}`
    );
  }

  const server = renderRevocations(result.revocations);
  if (server.length > 0) lines.push('', ...server);

  const kept: string[] = [];
  // Always said, including on a second run: "your config files are still
  // yours" is a fact about what this command did not do.
  kept.push(
    anything
      ? '  your agent config files, with only the entries above taken out'
      : '  your agent config files, untouched'
  );
  for (const file of result.retired.kept) {
    kept.push(
      file.why === 'edited'
        ? `  ${displayPath(file.path)}, edited since Harbor wrote it, so it is yours now`
        : `  ${displayPath(file.path)}, which Harbor cannot prove it wrote`
    );
  }
  for (const plugin of result.plugins) {
    const remove = pluginRemoveCommand(plugin.agent, plugin.key);
    kept.push(
      `  the Harbor plugin in ${pluginAgentName(plugin.agent)} (${plugin.key}). Its hooks run nothing now.`,
      plugin.agent === 'cursor' ? `  To remove it, ${remove}` : `  Remove it with \`${remove}\``
    );
  }

  lines.push('', 'Left in place, because Harbor did not write them:', ...kept);

  if (result.cloudAgentRepo !== null) {
    lines.push(
      '',
      `${displayPath(result.cloudAgentRepo)} still has the files \`harbor init --repo\` wrote for cloud`,
      'agents: .harbor/, the harbor-agent server in .mcp.json, its hooks in',
      '.claude/settings.json and one line in AGENTS.md. They run nothing without',
      'their key. They are committed, so delete them in a commit of your own.'
    );
  }

  lines.push('', ...UNINSTALL_CLOSING);

  // Last, because it is the one thing left to run, and it can only run after
  // this command has exited (`findGlobalPackage`).
  if (result.globalPackage !== null) {
    lines.push(
      '',
      `The \`harbor\` command is still installed (${displayPath(result.globalPackage)}).`,
      'To remove it too, run:',
      `  npm uninstall -g ${PACKAGE}`
    );
  }

  return lines.join('\n');
}
