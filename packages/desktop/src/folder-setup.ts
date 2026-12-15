// How Harbor is set up for one chat's folder and agent, behind the bridge: the
// Threads page asks it so a chat can say "Harbor isn't connected to Cursor here"
// and fix it.
//
// Every answer is the CLI's own: `harbor status --json` in the folder (the repo is
// bound, each agent's hooks and MCP entry, recording on or paused), `harbor check`
// for whether the guard stops commands at all, `harbor on` / `harbor off` in the
// project, and the `init` that `harbor update` re-runs, narrowed to the one agent.

import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';

import { initArgv, readInstallChoices, type InstallChoices } from '../../cli/src/install-choices.js';
import { repoOfCwd } from '../../cli/src/knowledge/discover.js';

import type { ListedProject } from './bridge.js';
import { CliError, isAbsolutePath, lastSaid, runCommandCheck, type RunCli } from './harbor-cli.js';

/** One line of `harbor status --json`. `paused` is off on purpose, never a fault. */
export interface FolderCheck {
  label: string;
  state: 'ok' | 'warn' | 'fail' | 'unknown' | 'paused';
  detail: string;
  fix?: string;
}

/** What the folder's setup is: `harbor status`'s lines, and whether the guard stops commands. */
export type FolderSetupReply =
  | { ok: true; checks: FolderCheck[]; guardOn: boolean }
  | { ok: false; error: string };

/** How turning Harbor on or off in a project ended: whether it now records there. */
export type HarborHereReply = { ok: true; on: boolean } | { ok: false; error: string };

/** How connecting one agent ended. */
export type ConnectAgentReply = { ok: true } | { ok: false; error: string };

const CHECK_STATES = new Set(['ok', 'warn', 'fail', 'unknown', 'paused']);

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A folder the page named: a full path to a folder that is there. */
function folderOf(folder: unknown): string | null {
  if (typeof folder !== 'string' || !isAbsolutePath(folder)) return null;
  try {
    return existsSync(folder) && statSync(folder).isDirectory() ? folder : null;
  } catch {
    return null;
  }
}

/** `harbor status --json`'s lines (a bare array), or null when the output is not that. */
export function statusChecks(stdout: string): FolderCheck[] | null {
  let rows: unknown;
  try {
    rows = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row): FolderCheck[] => {
    const { label, state, detail, fix } = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
    if (typeof label !== 'string' || typeof state !== 'string' || !CHECK_STATES.has(state)) return [];
    return [
      {
        label,
        state: state as FolderCheck['state'],
        detail: typeof detail === 'string' ? detail : '',
        ...(typeof fix === 'string' && fix !== '' ? { fix } : {}),
      },
    ];
  });
}

/**
 * Read how Harbor is set up in `folder`, changing nothing: `harbor status --json`
 * run there (it exits non-zero when a line fails, so its output is read whatever
 * the exit code), and the guard from `harbor check`.
 */
export async function readFolderSetup(run: RunCli, folder: unknown): Promise<FolderSetupReply> {
  const dir = folderOf(folder);
  if (dir === null) return { ok: false, error: 'This chat ran in a folder that is not on this computer any more.' };
  const result = await run(['status', '--json'], 60_000, {}, dir);
  if (result.code === 127) return { ok: false, error: 'Harbor could not find the harbor command on this computer. Run harbor app once from your terminal.' };
  const checks = statusChecks(result.stdout);
  if (checks === null) {
    return {
      ok: false,
      error:
        result.code === 124
          ? 'Checking Harbor here took more than a minute and was stopped. Try again.'
          : `Harbor could not check ${basename(dir)}. Run harbor status there in your terminal to see why.`,
    };
  }
  // `true` is a command no rule stops: only the guard's own on or off is read.
  let guardOn = true;
  try {
    guardOn = (await runCommandCheck(run, dir, 'true')).guardOn;
  } catch {
    // An older CLI with no `check`: the hooks still say the most; leave the guard as on.
  }
  return { ok: true, checks, guardOn };
}

/** What turning Harbor on or off needs from the app. */
export interface HarborHereDeps {
  /** The projects the last scan listed: the folder must be one of them. */
  scanned(): readonly ListedProject[];
}

/**
 * `harbor on` or `harbor off` in the project `folder` is in. Only a project the
 * last scan listed: in a folder with no repo the same verb would switch every
 * such folder on this computer, which nobody looking at one chat asked for.
 */
export async function setHarborHere(run: RunCli, folder: unknown, on: unknown, deps: HarborHereDeps): Promise<HarborHereReply> {
  if (typeof on !== 'boolean') return { ok: false, error: 'Say whether Harbor should be on or off here.' };
  const dir = folderOf(folder);
  const root = dir === null ? null : repoOfCwd(dir);
  const project = root === null ? undefined : deps.scanned().find((each) => each.path === root);
  if (dir === null || project === undefined) {
    return { ok: false, error: 'This folder is not a project Harbor lists. Add it to Harbor first.' };
  }
  const result = await run([on ? 'on' : 'off', '--json'], 60_000, {}, project.path);
  if (result.code === 127) return { ok: false, error: 'Harbor could not find the harbor command on this computer. Run harbor app once from your terminal.' };
  if (result.code !== 0) {
    return { ok: false, error: `Harbor could not turn ${on ? 'on' : 'off'} in ${project.name}. Run harbor ${on ? 'on' : 'off'} there in your terminal to see why.` };
  }
  try {
    const answer = JSON.parse(result.stdout) as { recall?: unknown; capture?: unknown };
    return { ok: true, on: answer.recall === true && answer.capture === true };
  } catch {
    return { ok: true, on };
  }
}

/** The agents `init` wires, by the page's id, and the flag that names each. */
const AGENT_FLAGS: Readonly<Record<string, { flag: string | null; optOut: keyof InstallChoices | null }>> = {
  claude: { flag: null, optOut: null },
  codex: { flag: '--codex', optOut: 'codex' },
  cursor: { flag: '--cursor', optOut: 'cursor' },
  copilot: { flag: '--copilot', optOut: 'copilot' },
  gemini: { flag: '--gemini', optOut: 'gemini' },
  opencode: { flag: '--opencode', optOut: 'opencode' },
  antigravity: { flag: '--antigravity', optOut: 'antigravity' },
};

/**
 * The `init` that connects `vendor`: the one `harbor update` re-runs (the last
 * init's opt-outs kept, no rules files sent), with this agent named, so it is
 * wired even if it was left out before, and `--no-bind`, so no folder is bound
 * on the way. Null for an agent Harbor does not wire.
 */
export function connectAgentArgs(vendor: string, choices: InstallChoices): string[] | null {
  const agent = AGENT_FLAGS[vendor];
  if (agent === undefined) return null;
  const kept: InstallChoices = agent.optOut === null ? choices : { ...choices, [agent.optOut]: true };
  const args = [...initArgv(kept)];
  if (agent.flag !== null) args.push(agent.flag);
  args.push('--no-bind', '--json');
  return args;
}

/** What connecting an agent needs from the app. */
export interface ConnectAgentDeps {
  /** What the last `init` was told to leave alone. */
  choices(): Promise<InstallChoices>;
}

export const systemConnectAgentDeps: ConnectAgentDeps = { choices: readInstallChoices };

/** Connect one agent to Harbor (its hooks and MCP entry), as `harbor update` would. */
export async function connectAgent(run: RunCli, vendor: unknown, deps: ConnectAgentDeps = systemConnectAgentDeps): Promise<ConnectAgentReply> {
  const args = typeof vendor === 'string' ? connectAgentArgs(vendor, await deps.choices()) : null;
  if (args === null) return { ok: false, error: 'Harbor does not connect this agent.' };
  try {
    const result = await run(args, 2 * 60_000);
    if (result.code === 0) return { ok: true };
    if (result.code === 127) throw new CliError('Harbor could not find the harbor command on this computer. Run harbor app once from your terminal.');
    if (result.code === 124) throw new CliError('Connecting took more than 2 minutes and was stopped. Run harbor init in your terminal.');
    // What init itself said, so the toast names the cause, not only that it failed.
    throw new CliError(`Harbor could not connect it: ${lastSaid(result)}`);
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
}
