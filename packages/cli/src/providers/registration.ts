// Is any agent on this machine actually going to run our hooks?
//
// A separate question from "are the scripts current": `install-hooks.ts` owns
// the files in `~/.harbor/bin`, but whether an agent executes them is a fact
// about that agent's own config. A machine whose `settings.json` was never
// written (a half-failed `init`) has current scripts and recalls nothing.
//
// Tolerant by construction. Every reader below returns "nothing of ours"
// on a file it cannot parse, which is the fail-closed direction: an unreadable
// config is a config we have not proved carries our hooks, and `update`'s answer
// to both is the same - re-run `init`, which is also what repairs the parse.

import * as claude from './claude.js';
import * as codex from './codex.js';
import * as copilot from './copilot.js';
import * as cursor from './cursor.js';
import type { AgentId } from './detect.js';

/** Where one agent registers Harbor, and how to tell from the text. */
interface AgentRegistration {
  /** The file its hook entries live in, `''` when there is none. */
  readonly readHooks: (home?: string) => Promise<string>;
  readonly hooksInstalled: (text: string) => boolean;
  /** The file its MCP entry lives in, `''` when there is none. */
  readonly readMcp: (home?: string) => Promise<string>;
  readonly mcpInstalled: (text: string) => boolean;
}

/**
 * One row per agent.
 *
 * A `Record<AgentId, …>` because a list here went stale once. The first Copilot
 * build wired it into `init`, `doctor` and `uninstall`, and not into the three hand-written
 * reads this table replaced: `harbor update` on a Copilot-only machine said no agent was
 * set up and re-ran `init` on every call, and `doctor` warned that no MCP server was
 * registered. An agent added to `AgentId` is now a compile error here
 * until it has a row, the rule `MINT_PROVIDER` states for tokens.
 */
const REGISTRATIONS: Record<AgentId, AgentRegistration> = {
  claude: {
    readHooks: claude.readClaudeSettings,
    hooksInstalled: (text) => claude.readInstalledHooks(text).installed,
    readMcp: claude.readClaudeMcpConfig,
    mcpInstalled: (text) => claude.readInstalledToken(text) !== null,
  },
  codex: {
    readHooks: codex.readCodexHooksJson,
    hooksInstalled: (text) => codex.readInstalledHooks(text).installed,
    readMcp: codex.readCodexConfig,
    // The table, not the bearer: a plugin's entry carries none (`doctor`'s MCP check).
    mcpInstalled: codex.hasMcpServer,
  },
  cursor: {
    readHooks: cursor.readCursorHooksJson,
    hooksInstalled: (text) => cursor.readInstalledHooks(text).installed,
    readMcp: cursor.readCursorMcpJson,
    mcpInstalled: cursor.hasMcpServer,
  },
  copilot: {
    readHooks: copilot.readCopilotHooksJson,
    hooksInstalled: (text) => copilot.readInstalledHooks(text).installed,
    readMcp: copilot.readCopilotMcpConfig,
    mcpInstalled: copilot.hasMcpServer,
  },
};

/** Every row, with its agent, minus the ones `except` names. */
function rows(except: readonly AgentId[]): AgentRegistration[] {
  return (Object.keys(REGISTRATIONS) as AgentId[])
    .filter((agent) => !except.includes(agent))
    .map((agent) => REGISTRATIONS[agent]);
}

/**
 * True when at least one agent config registers at least one of our hooks.
 *
 * Deliberately ANY rather than ALL: a Codex-only machine is a correct install
 * (see `detect.ts`), so requiring every vendor would report a healthy machine as
 * broken and offer a fix that changes nothing.
 */
export async function anyHookRegistered(home?: string): Promise<boolean> {
  const all = rows([]);
  const texts = await Promise.all(all.map((row) => row.readHooks(home)));
  return all.some((row, i) => row.hooksInstalled(texts[i] ?? ''));
}

/**
 * True when an agent other than those in `except` registers our MCP server in its own
 * config. `doctor` asks it about every agent but Claude, whose two files it reads itself.
 */
export async function anyMcpServerRegistered(
  home?: string,
  except: readonly AgentId[] = []
): Promise<boolean> {
  const others = rows(except);
  const texts = await Promise.all(others.map((row) => row.readMcp(home)));
  return others.some((row, i) => row.mcpInstalled(texts[i] ?? ''));
}
