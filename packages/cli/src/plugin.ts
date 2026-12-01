// Harbor's plugins for Claude Code, Codex and Cursor, as this machine sees them: the names an
// installed plugin goes by, the commands that log it in or remove it, and how `doctor`, `status`
// and `uninstall` find one that is enabled. A plugin carries no hook source, only a launcher
// (`hooks/run.sh`) that execs the binary `harbor init --plugin <agent>` put there, so its hook
// entries are derived from what `harbor init` registers. The marketplace files themselves are
// built by `plugin-build.ts`.

import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { gitRoot } from './origin.js';
import {
  CLAUDE_HOOK_REGISTRATIONS,
  HOOK_CONTEXT_BASENAME,
  hookGroupFor,
  type HookPaths,
} from './providers/claude.js';
import * as codex from './providers/codex.js';
import * as cursor from './providers/cursor.js';

import { PLUGIN_AGENTS, PLUGIN_NAME, type PluginAgent } from './plugin-names.js';

export { PLUGIN_AGENTS, PLUGIN_NAME, type PluginAgent };

/** The marketplace's name. A default install is `harbor@harbor`, in both agents. */
export const MARKETPLACE_NAME = 'harbor';

export const LAUNCHER_PATH = 'hooks/run.sh';
/**
 * Codex's plugin-only hook: it carries the sign-in hint at the start of a
 * session, because none of the hooks `init` registers for Codex is on
 * `SessionStart`. It has no binary today, so after the sign-in it does nothing;
 * a `session-start.mjs` shipped later would run without a new hook definition.
 */
export const CODEX_SESSION_START_HOOK = 'session-start';
const CODEX_SESSION_START_TIMEOUT_S = 5;

/** What differs between the three plugins. */
interface AgentPlugin {
  readonly displayName: string;
  /** The variable the agent sets to the plugin's folder, as hook commands name it. */
  readonly rootVar: string;
  /**
   * The files where `harbor init` registers Harbor's hooks for this agent, as
   * shell words. The launcher stands down while any of them names them.
   */
  readonly configHooksFile: string;
  /** Where those files are, for people. */
  readonly configHooksLabel: string;
  /** How a user of this agent runs the plugin's sign-in, and its check. */
  readonly login: string;
  readonly status: string;
  /** The hook that says how to sign in, before the sign-in. */
  readonly hintHook: string;
  /** What that hook prints, given the sentence to say. */
  readonly hint: (text: string) => Record<string, string>;
  /**
   * The one event the hint is for, when `hintHook` runs on more than one. The
   * launcher reads it off the payload on stdin.
   */
  readonly hintEvent?: string;
  /**
   * A variable set only when ANOTHER agent runs this plugin's hooks. The
   * launcher stands down while it is set.
   */
  readonly foreignVar?: string;
}

export const AGENT_PLUGINS: Readonly<Record<PluginAgent, AgentPlugin>> = {
  claude: {
    displayName: 'Claude Code',
    rootVar: 'CLAUDE_PLUGIN_ROOT',
    configHooksFile: '"$HOME/.claude/settings.json"',
    configHooksLabel: '~/.claude/settings.json',
    login: '/harbor:login',
    status: '/harbor:status',
    hintHook: hookName(sessionStartBasename()),
    hint: (text) => ({ systemMessage: text }),
    // Cursor runs installed Claude Code plugins' hooks too, and sets this for
    // every plugin hook it runs; Claude Code never does.
    foreignVar: 'CURSOR_PLUGIN_ROOT',
  },
  codex: {
    displayName: 'Codex',
    // Codex also sets `CLAUDE_PLUGIN_ROOT`, as an alias. `PLUGIN_ROOT` is its own.
    rootVar: 'PLUGIN_ROOT',
    // KEEP IN SYNC with `resolveCodexPaths`: `CODEX_HOME` moves the file.
    configHooksFile: '"${CODEX_HOME:-$HOME/.codex}/hooks.json"',
    configHooksLabel: '~/.codex/hooks.json',
    login: '$harbor:login',
    status: '$harbor:status',
    hintHook: CODEX_SESSION_START_HOOK,
    hint: (text) => ({ systemMessage: text }),
  },
  cursor: {
    displayName: 'Cursor',
    // Cursor expands it in a hook's command. The environment variable of the
    // same name is not reliable: from the second hook of a session on, it named
    // another installed plugin. The launcher never reads it.
    rootVar: 'CURSOR_PLUGIN_ROOT',
    // Cursor also runs the Claude Code hooks in `settings.json`, so `harbor
    // init`'s hooks there would run beside the plugin's.
    configHooksFile: '"$HOME/.cursor/hooks.json" "$HOME/.claude/settings.json"',
    configHooksLabel: '~/.cursor/hooks.json or ~/.claude/settings.json',
    login: '/harbor:login',
    status: '/harbor:status',
    // Recall rides `sessionStart` and every prompt here, and the hint
    // is for the start of a chat only.
    hintHook: hookName(HOOK_CONTEXT_BASENAME),
    hintEvent: 'sessionStart',
    // Cursor's `sessionStart` has no field the user sees, only context for the
    // model, so the model is asked to pass it on and not to act on it.
    hint: (text) => ({
      additional_context:
        `Harbor, a plugin in this Cursor, says: "${text}" ` +
        'Mention this to the user once, briefly. Do not run the sign-in yourself.',
    }),
  },
};

export function pluginAgentName(agent: PluginAgent): string {
  return AGENT_PLUGINS[agent].displayName;
}

/** How to take the plugin, enabled under `key`, out of `agent`. */
export function pluginRemoveCommand(agent: PluginAgent, key: string): string {
  if (agent === 'codex') return `codex plugin remove ${key}`;
  if (agent === 'cursor') return `uninstall it from Cursor's plugins page, or delete ${key}`;
  return `claude plugin uninstall ${key}`;
}

export function hookName(basename: string): string {
  return basename.replace(/\.mjs$/, '');
}

/** The hook registered on Claude Code's `SessionStart`, where its sign-in hint rides. */
function sessionStartBasename(): string {
  const row = CLAUDE_HOOK_REGISTRATIONS.find((r) => r.event === 'SessionStart');
  if (row === undefined) throw new Error('no SessionStart hook is registered');
  return row.basename;
}

/**
 * The command a plugin hook entry runs.
 *
 * Keep these strings stable across releases. Codex asks each user to
 * trust a plugin's hooks again whenever a hook definition changes;
 * measured, the trust hash covers this string before `${PLUGIN_ROOT}` is
 * expanded, so a new version folder keeps it. A release changes the binary
 * behind the command, never the command.
 */
export function pluginLauncherCommand(agent: PluginAgent, hook: string): string {
  return `sh "\${${AGENT_PLUGINS[agent].rootVar}}/${LAUNCHER_PATH}" ${hook}`;
}

/** `harbor init`'s hook paths, with each script replaced by its launcher command. */
function launcherPaths(agent: PluginAgent): HookPaths {
  const paths: Partial<Record<keyof HookPaths, string>> = {};
  for (const row of CLAUDE_HOOK_REGISTRATIONS) {
    paths[row.path] = pluginLauncherCommand(agent, hookName(row.basename));
  }
  return paths as HookPaths;
}

/** `hooks/hooks.json` for `agent`: what `harbor init` registers, launched. */
export function pluginHooksJson(agent: PluginAgent): {
  version?: number;
  description?: string;
  hooks: Record<string, unknown[]>;
} {
  if (agent === 'codex') return codexHooksJson();
  if (agent === 'cursor') return cursorHooksJson();
  const hooks: Record<string, unknown[]> = {};
  for (const row of CLAUDE_HOOK_REGISTRATIONS) {
    const group = hookGroupFor(row, pluginLauncherCommand('claude', hookName(row.basename)));
    (hooks[row.event] ??= []).push(group);
  }
  return { hooks };
}

/**
 * Codex's `hooks.json`: `codex.mergeHooks`'s own output with launcher commands
 * for paths, plus the `SessionStart` hint.
 */
function codexHooksJson(): { description: string; hooks: Record<string, unknown[]> } {
  const merged = JSON.parse(codex.mergeHooks('', launcherPaths('codex'))) as {
    hooks: Record<string, unknown[]>;
  };
  const hint = {
    hooks: [
      {
        type: 'command',
        command: pluginLauncherCommand('codex', CODEX_SESSION_START_HOOK),
        timeout: CODEX_SESSION_START_TIMEOUT_S,
      },
    ],
  };
  return {
    description: "Harbor's hooks, run from the Harbor plugin",
    hooks: { SessionStart: [hint], ...merged.hooks },
  };
}

/**
 * Cursor's `hooks.json`: `cursor.mergeHooks`'s own output (version, events,
 * matchers, timeouts) with each command swapped for its launcher.
 *
 * It is given bare hook names for paths, and swaps them after: `mergeHooks`
 * shell-quotes any command that needs it, and a launcher command (spaces,
 * quotes) would come back as one quoted word Cursor cannot run.
 */
function cursorHooksJson(): { version: number; hooks: Record<string, unknown[]> } {
  const names: Partial<Record<keyof HookPaths, string>> = {};
  for (const row of CLAUDE_HOOK_REGISTRATIONS) names[row.path] = hookName(row.basename);
  const merged = JSON.parse(cursor.mergeHooks('', names as HookPaths)) as {
    version: number;
    hooks: Record<string, { command: string }[]>;
  };
  for (const entries of Object.values(merged.hooks)) {
    for (const entry of entries) entry.command = pluginLauncherCommand('cursor', entry.command);
  }
  return merged;
}

/**
 * What one Claude Code settings file says about this plugin, or null when it
 * says nothing.
 *
 * Matched on the plugin name, not the marketplace: whoever imports the
 * plugin into their own marketplace enables `harbor@<theirs>`.
 */
export function harborPluginSetting(
  settings: string
): { readonly key: string; readonly enabled: boolean } | null {
  let root: unknown;
  try {
    root = JSON.parse(settings);
  } catch {
    return null;
  }
  if (root === null || typeof root !== 'object') return null;
  const plugins = (root as Record<string, unknown>).enabledPlugins;
  if (plugins === null || typeof plugins !== 'object' || Array.isArray(plugins)) return null;
  for (const [key, value] of Object.entries(plugins as Record<string, unknown>)) {
    if (key.startsWith(`${PLUGIN_NAME}@`) && typeof value === 'boolean') {
      return { key, enabled: value };
    }
  }
  return null;
}

/** Managed settings, where the machine's managed policy turns the plugin on. */
function managedSettingsPath(): string {
  if (process.platform === 'darwin') {
    return '/Library/Application Support/ClaudeCode/managed-settings.json';
  }
  if (process.platform === 'win32') return 'C:\\ProgramData\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

/**
 * The key Claude Code enables this plugin under for a session in `cwd`, or null.
 *
 * Read in Claude Code's own precedence, managed first and the user's file
 * last, and the first file that names the plugin decides: a repo that switches
 * it off wins over a user who switched it on.
 */
export async function findEnabledHarborPlugin(
  cwd: string,
  home: string = homedir()
): Promise<string | null> {
  const root = gitRoot(cwd) ?? cwd;
  const paths = [
    managedSettingsPath(),
    join(root, '.claude', 'settings.local.json'),
    join(root, '.claude', 'settings.json'),
    join(home, '.claude', 'settings.json'),
  ];
  for (const path of paths) {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      continue;
    }
    const setting = harborPluginSetting(text);
    if (setting !== null) return setting.enabled ? setting.key : null;
  }
  return null;
}

/**
 * Whether the Claude Code plugin installed under `key` carries hooks of its
 * own. Versions before 0.6.24 do; later ones ship none, and their
 * `/harbor:login` registers the hooks in `settings.json` instead. Read from
 * Claude Code's `~/.claude/plugins/installed_plugins.json`: true when any
 * install of `key` has a `hooks/hooks.json`. Unreadable means false, so the
 * fix offered is `/harbor:login`, which is right for every version.
 */
export async function claudePluginShipsHooks(
  key: string,
  home: string = homedir()
): Promise<boolean> {
  let root: unknown;
  try {
    root = JSON.parse(
      await readFile(join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8')
    );
  } catch {
    return false;
  }
  if (root === null || typeof root !== 'object') return false;
  const plugins = (root as Record<string, unknown>).plugins;
  if (plugins === null || typeof plugins !== 'object') return false;
  const installs = (plugins as Record<string, unknown>)[key];
  if (!Array.isArray(installs)) return false;
  for (const install of installs) {
    const path = (install as { installPath?: unknown } | null)?.installPath;
    if (typeof path !== 'string') continue;
    try {
      await readFile(join(path, 'hooks', 'hooks.json'), 'utf8');
      return true;
    } catch {
      // Not this install.
    }
  }
  return false;
}

/**
 * The key Codex enables this plugin under, read from its `config.toml`, or
 * null. Matched on the plugin name for the same reason as Claude's.
 */
export function findEnabledCodexPlugin(config: string): string | null {
  const setting = codex.readPluginSetting(config, PLUGIN_NAME);
  return setting?.enabled === true ? setting.key : null;
}

/** How many hook entries `agent`'s plugin registers. */
export function pluginHookCount(agent: PluginAgent): number {
  return Object.values(pluginHooksJson(agent).hooks)
    .flat()
    .reduce<number>((sum, group) => {
      // Claude's and Codex's entries are groups of hooks; Cursor's are the hooks.
      const hooks = (group as { hooks?: unknown[] }).hooks;
      return sum + (Array.isArray(hooks) ? hooks.length : 1);
    }, 0);
}

/**
 * Where Harbor's Cursor plugin is installed, or null. Cursor keeps no
 * enabled-plugins list we can read, so this looks where it puts a plugin: its
 * marketplace cache and the local plugins folder.
 *
 * The cache layout (`plugins/cache/<marketplace>/<plugin>/<version>/`) is
 * read from other plugins' docs, not measured here yet; L3 checks it.
 */
export async function findInstalledCursorPlugin(home: string = homedir()): Promise<string | null> {
  const plugins = join(home, '.cursor', 'plugins');
  const isHarbor = async (dir: string): Promise<boolean> => {
    try {
      const manifest = JSON.parse(
        await readFile(join(dir, '.cursor-plugin', 'plugin.json'), 'utf8')
      ) as { name?: unknown };
      return manifest.name === PLUGIN_NAME;
    } catch {
      return false;
    }
  };
  const local = join(plugins, 'local', PLUGIN_NAME);
  if (await isHarbor(local)) return local;
  const cache = join(plugins, 'cache');
  for (const market of await readdir(cache).catch(() => [] as string[])) {
    const root = join(cache, market, PLUGIN_NAME);
    for (const version of await readdir(root).catch(() => [] as string[])) {
      if (await isHarbor(join(root, version))) return join(root, version);
    }
  }
  return null;
}


/**
 * The prefix of the Codex trust stamps for the plugin enabled as `key`: Codex
 * keys a plugin's hooks `<key>:hooks/hooks.json:<event>:<group>:<hook>`.
 */
export function codexPluginTrustPrefix(key: string): string {
  return `${key}:hooks/hooks.json`;
}
