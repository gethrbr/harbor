// Asks every agent config whether it can be written, before `init` writes any.
//
// A file that cannot be parsed would otherwise fail `init` at write 4, after a
// token was minted, the repo bound and the MCP entry written. A pure read, so
// it runs before the browser opens or `~/.harbor` is touched, and an `init` that
// stops here leaves the machine as it found it.
//
// It asks the writers, not a second parser: each provider's `configFaults` runs
// that provider's own parse rules. Codex's `config.toml` is judged by its
// reader, since its writer accepts any text and Codex refuses a file that does
// not parse (`codexConfigFaults`).

import * as claude from './claude.js';
import * as codex from './codex.js';
import { codexConfigFaults } from './codex-trust.js';
import * as copilot from './copilot.js';
import * as cursor from './cursor.js';
import { AgentConfigsUnreadableError, type ConfigFault } from './config-fault.js';
import type { AgentId } from './detect.js';
import * as antigravity from './antigravity.js';
import * as gemini from './gemini.js';
import * as opencode from './opencode.js';

/**
 * Every unreadable config among the agents this `init` is about to configure.
 *
 * Scoped to the SELECTED agents on purpose: a stale `~/.cursor/mcp.json` on a
 * machine installing Claude only is not this install's problem, and refusing to
 * proceed over it would be a new way for `init` to fail on a machine it could
 * have configured perfectly.
 */
export async function agentConfigFaults(
  agents: readonly AgentId[],
  home?: string
): Promise<readonly ConfigFault[]> {
  const faults: ConfigFault[] = [];
  for (const agent of agents) {
    if (agent === 'claude') {
      faults.push(...(await claude.configFaults(home)));
      continue;
    }
    if (agent === 'codex') {
      faults.push(...(await codex.configFaults(home)));
      faults.push(...(await codexConfigFaults({ home })));
      continue;
    }
    // Spelled out rather than defaulted, the same rule `init`'s install loop
    // follows: `AgentId` gaining a person must not silently inherit Cursor's
    // preflight.
    if (agent === 'cursor') {
      faults.push(...(await cursor.configFaults(home)));
      continue;
    }
    if (agent === 'copilot') {
      faults.push(...(await copilot.configFaults(home)));
      continue;
    }
    if (agent === 'gemini') {
      faults.push(...(await gemini.configFaults(home)));
      continue;
    }
    if (agent === 'antigravity') {
      faults.push(...(await antigravity.configFaults(home)));
      continue;
    }
    if (agent === 'opencode') {
      faults.push(...(await opencode.configFaults(home)));
      // A `plugins/harbor.js` that is not Harbor's is never overwritten: said before init writes anything.
      const plugin = opencode.readInstalledPlugin(await opencode.readOpenCodePlugin(home).catch(() => ''));
      if (plugin.foreign) {
        faults.push({ path: opencode.pluginPath(home), detail: "not Harbor's plugin; rename it, then run harbor init again" });
      }
      continue;
    }
  }
  return faults;
}

/**
 * Throw one error naming every file that has to be fixed.
 *
 * All of them, not the first. Somebody with a truncated `settings.json`
 * and a commented `mcp.json` should fix both and re-run once, rather than
 * discovering the second one after the first repair.
 */
export async function assertAgentConfigsWritable(
  agents: readonly AgentId[],
  home?: string
): Promise<void> {
  const faults = await agentConfigFaults(agents, home);
  if (faults.length === 0) return;
  throw new AgentConfigsUnreadableError(faults);
}
