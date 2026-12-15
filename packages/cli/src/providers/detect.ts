// Which agents are on this machine - the input to `init`'s "write what is here"
// decision.
//
// Detecting rather than always writing keeps a live workspace bearer out of the
// config of an agent the user does not run. The cost is that an agent installed
// after `harbor init` recalls nothing, so `doctor` prints "installed but not
// configured" for it.

import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { resolveCodexPaths } from './codex.js';
import { resolveCopilotPaths, vscodeUserDirs } from './copilot.js';
import { resolveCursorPaths } from './cursor.js';
import { resolveGeminiPaths } from './gemini-paths.js';
import { resolveOpenCodePaths } from './opencode-paths.js';
import { resolveAntigravityPaths } from './antigravity.js';

export type AgentId = 'claude' | 'codex' | 'cursor' | 'copilot' | 'gemini' | 'opencode' | 'antigravity';

/**
 * The backend `provider` each agent's MCP connection is minted under.
 *
 * One row per agent: `generateToken` dedupes on (userId, workspaceId,
 * provider), so each agent gets its own connection row and `DELETE ?provider=`
 * revokes one without the others. The `Record<AgentId, string>` makes a missing
 * provider a compile error.
 *
 * The values are entries of a closed backend enum (`providerEnum` in
 * `backend/src/lib/validations/mcp-setup.validation.ts`); anything else is a
 * 400 at mint time. `mint-provider.test.ts` reads that enum off disk.
 */
export const MINT_PROVIDER: Record<AgentId, string> = {
  claude: 'claude_code',
  codex: 'codex',
  cursor: 'cursor',
  copilot: 'copilot',
  gemini: 'gemini_cli',
  opencode: 'opencode',
  antigravity: 'antigravity',
};

export interface AgentPresence {
  readonly claude: boolean;
  readonly codex: boolean;
  readonly cursor: boolean;
  readonly copilot: boolean;
  readonly gemini: boolean;
  readonly opencode: boolean;
  readonly antigravity: boolean;
}

/**
 * The file a shell would run for `name`, or `null` when PATH has none.
 *
 * A hand-rolled `which`, because this package ships with zero runtime
 * dependencies. On Windows, PATHEXT decides what counts as executable; nothing
 * else does, so the extension list is consulted rather than assumed.
 *
 * `skip` drops whole PATH entries. `init` passes npx's cache, which npx puts on
 * the PATH of the process it runs and which no later terminal will have.
 */
export async function whichOnPath(
  name: string,
  opts: {
    readonly path?: string;
    readonly pathext?: string;
    readonly platform?: NodeJS.Platform;
    readonly skip?: (dir: string) => boolean;
  } = {}
): Promise<string | null> {
  const raw = opts.path ?? process.env.PATH;
  if (raw === undefined || raw.trim() === '') return null;
  const platform = opts.platform ?? process.platform;
  const exts =
    platform === 'win32'
      ? (opts.pathext ?? process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of raw.split(platform === 'win32' ? ';' : delimiter)) {
    if (dir === '' || opts.skip?.(dir) === true) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Next candidate.
      }
    }
  }
  return null;
}

/** Is `name` an executable on PATH? */
async function onPath(name: string): Promise<boolean> {
  return (await whichOnPath(name)) !== null;
}

/** Is `path` a directory? `false` for anything missing or unreadable. */
export async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Has VS Code's agent mode run a session on this machine? It keeps each one's transcript
 * under `workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/` (VS Code 1.142.0).
 *
 * Not "is VS Code installed". Copilot Chat ships inside VS Code now, and it writes
 * `~/.copilot/ide/<id>.lock` on start, so both are true on machines whose owner never used
 * Copilot. A transcript exists only once someone ran the agent.
 */
async function usedVsCodeAgent(home: string): Promise<boolean> {
  const found = await Promise.all(
    vscodeUserDirs(home).map(async (user) => {
      let hashes: string[];
      try {
        hashes = await readdir(join(user, 'workspaceStorage'));
      } catch {
        return false;
      }
      const hits = await Promise.all(
        hashes.map((hash) => dirExists(join(user, 'workspaceStorage', hash, 'GitHub.copilot-chat', 'transcripts')))
      );
      return hits.includes(true);
    })
  );
  return found.includes(true);
}

/**
 * Two signals per agent, OR'd: its config directory, or its binary on PATH.
 *
 * Either alone is enough on purpose. A user who has run the agent once has the
 * directory even if the binary later moved; a user who just installed it has the
 * binary and no directory yet. Requiring both would miss the second case, which
 * is precisely the day-one user this item exists for.
 */
export async function detectAgents(home: string = homedir()): Promise<AgentPresence> {
  const [
    claudeDir,
    claudeBin,
    codexDir,
    codexBin,
    cursorDir,
    cursorBin,
    cursorAgentBin,
    copilotConfig,
    copilotBin,
    vscodeAgent,
    geminiFirstRun,
    geminiBin,
    openCodeConfig,
    openCodeBin,
    openCodeInstalled,
    antigravityDir,
    antigravityBin,
  ] = await Promise.all([
      dirExists(join(home, '.claude')),
      onPath('claude'),
      dirExists(resolveCodexPaths(home).codexDir),
      onPath('codex'),
      dirExists(resolveCursorPaths(home).cursorDir),
      onPath('cursor'),
      // Two binaries, and checking one is a day-one miss. The editor
      // installs `cursor`; the terminal agent - the surface these hooks actually
      // run under - installs `cursor-agent`, and on this machine they live in
      // different directories (`~/.local/bin` and `/opt/homebrew/bin`). A user
      // who has only ever installed the agent has no `cursor` on PATH at all.
      onPath('cursor-agent'),
      // Copilot's FILE, not its directory. `~/.copilot` is also where
      // third-party skill installers drop `skills/`, so the directory exists on
      // machines that have never run Copilot (this one did). `config.json` is
      // written on Copilot's first launch (measured: `firstLaunchAt`), so it
      // means what the directory only suggests.
      fileExists(join(resolveCopilotPaths(home).copilotDir, 'config.json')),
      onPath('copilot'),
      // VS Code's agent mode runs Copilot's hook file too, and someone who only ever
      // uses it has neither of the two above.
      usedVsCodeAgent(home),
      // Gemini CLI writes `installation_id` on its first run. The bare `~/.gemini`
      // directory is not enough: other Google tools create it too.
      geminiRanHere(home),
      onPath('gemini'),
      dirExists(resolveOpenCodePaths(home).configDir),
      onPath('opencode'),
      // The curl installer puts the binary in `~/.opencode/bin`, which a new
      // shell has on PATH but this process may not.
      fileExists(join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode')),
      // Antigravity CLI makes `~/.gemini/antigravity-cli` on its first run. Not `~/.gemini`
      // itself: Gemini CLI and other Google tools share that one.
      dirExists(resolveAntigravityPaths(home).appDir),
      onPath('agy'),
    ]);
  return {
    claude: claudeDir || claudeBin,
    codex: codexDir || codexBin,
    cursor: cursorDir || cursorBin || cursorAgentBin,
    copilot: copilotConfig || copilotBin || vscodeAgent,
    gemini: geminiFirstRun || geminiBin,
    opencode: openCodeConfig || openCodeBin || openCodeInstalled,
    antigravity: antigravityDir || antigravityBin,
  };
}

/** Gemini CLI's first-run marks: `installation_id` or `settings.json` in its home. */
async function geminiRanHere(home: string): Promise<boolean> {
  const dir = resolveGeminiPaths(home).geminiDir;
  const marks = await Promise.all([
    fileExists(join(dir, 'installation_id')),
    fileExists(join(dir, 'settings.json')),
  ]);
  return marks.includes(true);
}

export interface AgentSelection {
  readonly agents: readonly AgentId[];
  /**
   * True when nothing was detected and we fell back to Claude.
   *
   * A no-op `init` would be the worst outcome available: it would report
   * success, write nothing, and leave the user with no way to tell that from a
   * working install. Falling back to the default and saying so keeps
   * `init` a command that always leaves the machine in a known state.
   */
  readonly fellBack: boolean;
}

/**
 * Resolve what `init` will configure: detection, overridden by explicit flags.
 *
 * `--codex` / `--no-codex`, `--cursor` / `--no-cursor` and `--copilot` /
 * `--no-copilot` are absolute: a user
 * who names an agent has told us something detection cannot know (it is about to
 * be installed; it is installed but they do not want it wired).
 */
export function selectAgents(
  present: AgentPresence,
  flags: {
    readonly codex?: boolean;
    readonly cursor?: boolean;
    readonly copilot?: boolean;
    readonly gemini?: boolean;
    readonly opencode?: boolean;
    readonly antigravity?: boolean;
  } = {}
): AgentSelection {
  const codex = flags.codex ?? present.codex;
  const cursor = flags.cursor ?? present.cursor;
  const copilot = flags.copilot ?? present.copilot;
  const gemini = flags.gemini ?? present.gemini;
  const opencode = flags.opencode ?? present.opencode;
  const antigravity = flags.antigravity ?? present.antigravity;
  const agents: AgentId[] = [];
  if (present.claude) agents.push('claude');
  if (codex) agents.push('codex');
  if (cursor) agents.push('cursor');
  if (copilot) agents.push('copilot');
  if (gemini) agents.push('gemini');
  if (opencode) agents.push('opencode');
  if (antigravity) agents.push('antigravity');
  if (agents.length === 0) return { agents: ['claude'], fellBack: true };
  return { agents, fellBack: false };
}
