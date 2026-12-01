// The agents Harbor does not wire itself, said out loud.
//
// `init` wires Claude Code, Codex, Cursor and Copilot CLI. Devin runs the hooks in
// `~/.claude/settings.json` by default (`read_config_from.claude`), so it gets
// Harbor through Claude's hooks unless that switch is off. Gemini CLI and OpenCode
// run none of them, so sessions in one get no rules or guardrails there.
//
// Detection only, and `warn` rather than `fail`: none of this is a fault in the
// install, and `doctor` exits non-zero only on a fault (`render.ts`).

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Check } from '../render.js';
import { dirExists, whichOnPath } from './detect.js';

/** An agent Harbor has no install for yet, by the binary it puts on PATH. */
interface UncoveredAgent {
  readonly bin: string;
  readonly name: string;
}

const UNCOVERED_AGENTS: readonly UncoveredAgent[] = [
  { bin: 'gemini', name: 'Gemini CLI' },
  { bin: 'opencode', name: 'OpenCode' },
];

export interface OtherAgentsSeen {
  readonly devin: boolean;
  /** Devin's `read_config_from.claude`; `true` when unset, which is Devin's default. */
  readonly devinReadsClaude: boolean;
  /** Display names of the agents on PATH that Harbor does not cover. */
  readonly uncovered: readonly string[];
}

/** Devin's user config, where `read_config_from` lives. */
export function devinConfigPath(home: string = homedir()): string {
  return join(home, '.config', 'devin', 'config.json');
}

/**
 * Whether Devin's config leaves the Claude import on. An unreadable or malformed
 * file reads as Devin would read no file at all: on.
 */
async function devinReadsClaudeConfig(home: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(devinConfigPath(home), 'utf8');
  } catch {
    return true;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return true;
    const from = (parsed as Record<string, unknown>).read_config_from;
    if (typeof from !== 'object' || from === null) return true;
    return (from as Record<string, unknown>).claude !== false;
  } catch {
    return true;
  }
}

/** What is on this machine besides the agents `init` wires. */
export async function detectOtherAgents(
  home: string = homedir(),
  path: string | undefined = process.env.PATH
): Promise<OtherAgentsSeen> {
  const onPath = path === undefined ? {} : { path };
  const [devinBin, devinDir, devinReadsClaude, ...uncoveredBins] = await Promise.all([
    whichOnPath('devin', onPath),
    dirExists(join(home, '.config', 'devin')),
    devinReadsClaudeConfig(home),
    ...UNCOVERED_AGENTS.map((agent) => whichOnPath(agent.bin, onPath)),
  ]);
  return {
    devin: devinBin !== null || devinDir,
    devinReadsClaude,
    uncovered: UNCOVERED_AGENTS.filter((_agent, i) => uncoveredBins[i] !== null).map(
      (agent) => agent.name
    ),
  };
}

/** One line per agent found, and none for an agent that is not here. */
export function otherAgentChecks(seen: OtherAgentsSeen, claudeHooksInstalled: boolean): Check[] {
  const checks: Check[] = [];
  if (seen.devin) {
    if (!seen.devinReadsClaude) {
      checks.push({
        label: 'Devin',
        state: 'warn',
        detail:
          "set not to read Claude Code's config, so Harbor's rules and guardrails do not run in it",
        fix: `set read_config_from.claude to true in ${devinConfigPath('~')}`,
      });
    } else if (!claudeHooksInstalled) {
      checks.push({
        label: 'Devin',
        state: 'warn',
        detail: "runs Claude Code's hooks, and Harbor's are not installed there",
        fix: 'harbor init',
      });
    } else {
      checks.push({
        label: 'Devin',
        state: 'ok',
        detail: "runs Harbor through Claude Code's hooks, guardrails included",
      });
    }
  }
  for (const name of seen.uncovered) {
    checks.push({
      label: name,
      state: 'warn',
      detail: 'on this machine, and Harbor does not cover it yet: its sessions get no Harbor rules and no guardrails',
    });
  }
  return checks;
}
