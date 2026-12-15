// `harbor status` - a few lines about THIS repo, no network.
//
// The distinction from `doctor` is deliberate and it is about latency, not
// depth: `status` answers "is this repo wired up and is it recording right now"
// from local files only, so it is instant and works on a plane. `doctor`
// diagnoses, and asks the server.
//
// The agent lines report state; they never diagnose. A hook installed
// from a path that dies with the app, a bearer scoped to another workspace, a
// script older than this CLI - all local facts, all deliberately absent here.
// They belong to `doctor`, and duplicating them would make `status` a second
// diagnostician that can disagree with the first.

import { authFileDamaged, readAuth } from '../auth/store.js';
import { OUTSIDE_REPOS_ORIGIN, displayOrigin, isHomeFolder, repoOrigin } from '../origin.js';
import { outsideReposCheck } from '../outside-repos.js';
import * as claude from '../providers/claude.js';
import * as codex from '../providers/codex.js';
import * as copilot from '../providers/copilot.js';
import * as cursor from '../providers/cursor.js';
import * as antigravity from '../providers/antigravity.js';
import * as gemini from '../providers/gemini.js';
import * as opencode from '../providers/opencode.js';
import { detectAgents, type AgentId, type AgentPresence } from '../providers/detect.js';
import { authFile, displayPath, syncedOriginsFile } from '../paths.js';
import { NOT_SET_UP_FIX, type Check } from '../render.js';
import {
  readSyncedConfigWithHealth,
  resolveArms,
  type SyncedConfigHealth,
} from '../state.js';

export interface StatusOptions {
  readonly cwd: string;
}

/** One agent's line, read from its own files, or `null` when there is nothing to say. */
type AgentLine = (present: AgentPresence, cwd: string) => Promise<Check | null>;

/**
 * Every agent's line, in the order they print.
 *
 * A `Record<AgentId, …>`, not a hand-written list, so a new agent is a compile
 * error here until it has a line. A missing line would read `Hooks not installed`
 * on a machine where that agent's install is already right.
 */
const AGENT_LINES: Record<AgentId, AgentLine> = {
  claude: async (present) => {
    const [settings, mcpConfig] = await Promise.all([claude.readClaudeSettings(), claude.readClaudeMcpConfig()]);
    return claudeLine(present, settings, mcpConfig);
  },
  codex: async (present) => {
    const [config, hooksJson] = await Promise.all([codex.readCodexConfig(), codex.readCodexHooksJson()]);
    return codexLine(present, config, hooksJson);
  },
  cursor: async (present) => {
    const [mcpJson, hooksJson] = await Promise.all([cursor.readCursorMcpJson(), cursor.readCursorHooksJson()]);
    return cursorLine(present, mcpJson, hooksJson);
  },
  copilot: async (present) => {
    const [mcpConfig, hooksJson] = await Promise.all([
      copilot.readCopilotMcpConfig(),
      copilot.readCopilotHooksJson(),
    ]);
    return copilotLine(present, mcpConfig, hooksJson);
  },
  gemini: async (present) => {
    const settings = await gemini.readGeminiSettings();
    const hooks = gemini.readInstalledHooks(settings);
    return wiringLine('Gemini CLI', present.gemini, gemini.hasMcpServer(settings), hooks.installed, `${hooks.commands.length} installed`);
  },
  opencode: async (present) => {
    const [config, plugin] = await Promise.all([opencode.readOpenCodeConfig(), opencode.readOpenCodePlugin()]);
    return wiringLine('OpenCode', present.opencode, opencode.hasMcpServer(config), opencode.pluginInstalled(plugin), 'plugin installed');
  },
  antigravity: async (present) => {
    const [hooksJson, mcpConfig] = await Promise.all([antigravity.readHooksFile(), antigravity.readMcpFile()]);
    const hooks = antigravity.readInstalledHooks(hooksJson);
    return wiringLine(
      'Antigravity',
      present.antigravity,
      antigravity.hasMcpServer(mcpConfig),
      hooks.installed && !hooks.disabled,
      `${hooks.commands.length} installed`
    );
  },
};

export async function runStatus(opts: StatusOptions): Promise<Check[]> {
  const [auth, { config, health }, present] = await Promise.all([
    readAuth(),
    readSyncedConfigWithHealth(),
    detectAgents(),
  ]);
  const origin = repoOrigin(opts.cwd);
  const bound = Boolean(config && origin !== '' && config.origins.includes(origin));
  // A folder with no remote is keyed on the reserved key, so its pause is the one read.
  const arms = config ? resolveArms(config.pause, origin === '' ? OUTSIDE_REPOS_ORIGIN : origin) : null;
  // The home folder runs nothing whatever that pause says, and `harbor on` there
  // does not lift it, so a Recording line would describe a switch that is not this
  // folder's. The Repo line says what holds here.
  const home = origin === '' && isHomeFolder(opts.cwd);

  const lines = await Promise.all(Object.values(AGENT_LINES).map((line) => line(present, opts.cwd)));
  const agents = lines.filter((line): line is Check => line !== null);
  // Nothing detected and nothing configured. `selectAgents` falls back to Claude
  // in exactly this case, so the report does too - a `status` that prints no
  // agent line at all would go green on a machine that recalls nothing, which is
  // the absence-PASS wearing the quietest hat available.
  if (agents.length === 0) agents.push(claudeNotInstalled());

  return [
    {
      label: 'Workspace',
      state: auth ? 'ok' : 'fail',
      detail: auth ? auth.workspaceName : authFileDamaged() ? `sign-in file damaged (${displayPath(authFile())})` : 'not signed in',
      ...(auth ? {} : { fix: NOT_SET_UP_FIX }),
    },
    origin === ''
      ? outsideReposCheck('Repo', config, home)
      : {
          label: 'Repo',
          state: bound ? 'ok' : 'fail',
          detail: bound ? displayOrigin(origin) : `${displayOrigin(origin)}: ${unboundReason(health)}`,
          ...(bound ? {} : { fix: 'harbor bind' }),
        },
    ...agents,
    ...(home
      ? []
      : [
          {
            label: 'Recording',
            // Paused is a state, not a fault, so it is not shown as one.
            state: !arms ? 'unknown' : arms.recall && arms.capture ? 'ok' : 'paused',
            detail: !arms
              ? 'not configured'
              : arms.recall && arms.capture
                ? 'on'
                : arms.recall
                  ? 'recall on, recording paused on purpose'
                  : 'paused, on purpose',
          } satisfies Check,
        ]),
  ];
}

/**
 * Why this repo is not in the allowlist, when the allowlist itself is the
 * reason.
 *
 * "Not bound" is a claim about the workspace, and a damaged local file is not
 * evidence for it: a truncated `~/.harbor/synced-origins.json` makes every repo
 * on the machine read as unbound. The repair is the same command either way,
 * so the two cases must be told apart, or `harbor bind` looks like it did
 * nothing.
 */
function unboundReason(health: SyncedConfigHealth): string {
  return health === 'damaged'
    ? `${displayPath(syncedOriginsFile())} is damaged, so no repo is readable`
    : 'not bound';
}

/** The line every uninstalled machine gets, and the fallback agent's failure. */
function claudeNotInstalled(): Check {
  return {
    label: 'Hooks',
    state: 'fail',
    detail: 'not installed',
    fix: 'harbor init',
  };
}

/**
 * Claude's line - printed only when Claude is on this machine or already wired.
 *
 * An agent that is neither present nor configured gets no line, because there
 * is nothing to say about it (`init` writes the agents it finds, so a
 * Codex-only machine is a correct install). Same rule as `codexLine`. Pinned by
 * `status.test.ts`, which asserts exit 0 on a
 * Codex-only machine and a `fail` when neither agent is wired.
 */
function claudeLine(
  present: AgentPresence,
  settings: string,
  mcpConfig: string,
): Check | null {
  // Two files on purpose: hooks live in `settings.json`, the MCP entry in
  // `~/.claude.json`. Reading `hasMcp` out of `settings` would make a correctly
  // installed machine look unwired.
  const hooks = claude.readInstalledHooks(settings);
  const hasMcp = claude.readInstalledToken(mcpConfig) !== null;
  if (!present.claude && !hasMcp && !hooks.installed) return null;
  if (!hooks.installed) return claudeNotInstalled();
  return { label: 'Hooks', state: 'ok', detail: 'installed' };
}

/**
 * Codex's line.
 *
 * The state worth reporting is `registered but not trusted`: `hooks.json` and
 * `config.toml` are correct and `codex` lists the hooks as enabled, but it
 * never executes one because the trust hash is missing. Every other line on
 * this report calls that loop healthy.
 *
 * Absent Codex is not a fault. `detectAgents` separates "you do not use Codex"
 * from "you use Codex and it is not wired".
 */
function codexLine(present: AgentPresence, config: string, hooksJson: string): Check | null {
  const hasMcp = codex.hasMcpServer(config);
  const hooks = codex.readInstalledHooks(hooksJson);
  if (!present.codex && !hasMcp && !hooks.installed) return null;


  if (!hasMcp && !hooks.installed) {
    return {
      label: 'Codex',
      state: 'warn',
      detail: 'installed here, but not configured',
      fix: 'harbor init',
    };
  }
  if (!hooks.installed) {
    return {
      label: 'Codex',
      state: 'fail',
      detail: 'MCP configured, but no hooks',
      fix: 'harbor init',
    };
  }
  if (!hasMcp) {
    return {
      label: 'Codex',
      state: 'fail',
      detail: 'hooks registered, but no MCP bearer',
      fix: 'harbor init',
    };
  }

  // Judged the way Codex judges it, like `doctor` (`tallyHookTrust`).
  const trust = codex.tallyHookTrust(config, hooksJson, codex.resolveCodexPaths().hooksJsonPath);
  if (trust.trusted === 0) {
    return {
      label: 'Codex',
      state: 'fail',
      detail: `${hooks.commands.length} hooks registered and NONE trusted`,
      fix: 'harbor init  (stamps the trust hashes `codex` reports)',
    };
  }
  if (trust.trusted < trust.hooks) {
    return {
      label: 'Codex',
      state: 'warn',
      detail: codex.describeTrustTally(trust),
      fix: 'harbor init  (stamps the trust hashes `codex` reports)',
    };
  }
  return {
    label: 'Codex',
    state: 'ok',
    detail: `${hooks.commands.length} installed, ${trust.trusted} trusted`,
  };
}

/**
 * Cursor's line: state, never diagnosis, like its two siblings.
 *
 * A stale hook path, a commented config `init` will refuse to rewrite and a
 * partial event set are local facts and belong to `doctor`; duplicating them
 * would make `status` a second diagnostician that can disagree with the first.
 * Cursor has no trust step (a written hook runs), so the "registered but not
 * trusted" state `codexLine` prints cannot happen.
 */
function cursorLine(present: AgentPresence, mcpJson: string, hooksJson: string): Check | null {
  const hasMcp = cursor.hasMcpServer(mcpJson);
  const hooks = cursor.readInstalledHooks(hooksJson);
  if (!present.cursor && !hasMcp && !hooks.installed) return null;

  if (!hasMcp && !hooks.installed) {
    return {
      label: 'Cursor',
      state: 'warn',
      detail: 'installed here, but not configured',
      fix: 'harbor init',
    };
  }
  if (!hooks.installed) {
    return {
      label: 'Cursor',
      state: 'fail',
      detail: 'MCP configured, but no hooks',
      fix: 'harbor init',
    };
  }
  if (!hasMcp) {
    return {
      label: 'Cursor',
      state: 'fail',
      detail: 'hooks registered, but no MCP bearer',
      fix: 'harbor init',
    };
  }
  return {
    label: 'Cursor',
    state: 'ok',
    detail: `${hooks.commands.length} installed`,
  };
}

/**
 * Copilot's line, Cursor's rules: state, never diagnosis, and no trust step, since
 * Copilot runs a user-level hook file as written. VS Code's `"chat.useHooks": false`
 * is a diagnosis, so it is `doctor`'s.
 */
function copilotLine(present: AgentPresence, mcpConfig: string, hooksJson: string): Check | null {
  const hasMcp = copilot.hasMcpServer(mcpConfig);
  const hooks = copilot.readInstalledHooks(hooksJson);
  if (!present.copilot && !hasMcp && !hooks.installed) return null;

  if (!hasMcp && !hooks.installed) {
    return {
      label: 'Copilot',
      state: 'warn',
      detail: 'installed here, but not configured',
      fix: 'harbor init',
    };
  }
  if (!hooks.installed) {
    return {
      label: 'Copilot',
      state: 'fail',
      detail: 'MCP configured, but no hooks',
      fix: 'harbor init',
    };
  }
  if (!hasMcp) {
    return {
      label: 'Copilot',
      state: 'fail',
      detail: 'hooks registered, but no MCP bearer',
      fix: 'harbor init',
    };
  }
  return {
    label: 'Copilot',
    state: 'ok',
    detail: `${hooks.commands.length} installed`,
  };
}

/**
 * The line for an agent with nothing to say past "is the MCP entry there, are the hooks
 * there": Copilot's rules, for agents with no trust step of their own.
 */
function wiringLine(
  label: string,
  present: boolean,
  hasMcp: boolean,
  hooksInstalled: boolean,
  okDetail: string
): Check | null {
  if (!present && !hasMcp && !hooksInstalled) return null;
  if (!hasMcp && !hooksInstalled) {
    return { label, state: 'warn', detail: 'installed here, but not configured', fix: 'harbor init' };
  }
  if (!hooksInstalled) return { label, state: 'fail', detail: 'MCP configured, but no hooks', fix: 'harbor init' };
  if (!hasMcp) return { label, state: 'fail', detail: 'hooks registered, but no MCP bearer', fix: 'harbor init' };
  return { label, state: 'ok', detail: okDetail };
}
