// Where a skill lands on this machine: one root per agent, and nothing else
// varies. Agent Skills is a shared standard (`<name>/SKILL.md`), so a surface
// owns only its root, and adding an agent is one line here plus the compile
// error `AgentId` raises elsewhere.
//
// Skills are copies, not symlinks into a shared store: ownership is per file,
// per root (`.harbor-managed` hashes a path, and behind a symlink one edit forks
// every root); a link claims a directory another installer may prune; and
// Windows symlinks need a privilege, so copies would be the fallback anyway.

import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { findManifestFile } from '../documents/manifest-file.js';
import { resolveCodexPaths } from './codex.js';
import { resolveCursorPaths } from './cursor.js';
import { detectAgents, type AgentId, type AgentPresence } from './detect.js';

/** The one file inside a skill directory. The standard's name, not ours. */
export const SKILL_FILE = 'SKILL.md';

/**
 * The agents Harbor ever wrote skills and documents for.
 *
 * Not every `AgentId`: these registries exist only for `retire-sync.ts` to clean
 * up what earlier releases wrote. Copilot never had a root to clean, and listing
 * its skills directory here would point that cleanup at a directory other
 * installers fill (`copilot.ts` explains why the directory alone proves nothing).
 * Gemini CLI, OpenCode and Antigravity arrived after Harbor stopped writing skills, so
 * no release ever wrote a root of theirs to clean.
 */
export type SurfaceAgentId = Exclude<AgentId, 'copilot' | 'gemini' | 'opencode' | 'antigravity'>;

/**
 * Each agent's home directory, the one thing that varies between surfaces.
 *
 * `CODEX_HOME` is honoured through `resolveCodexPaths`, the same resolver `init`
 * writes `config.toml` with, so there is one spelling of where Codex lives. The
 * payload directories hang off this registry rather than each listing every agent.
 */
export const AGENT_ROOT: Record<SurfaceAgentId, (home: string) => string> = {
  claude: (home) => join(home, '.claude'),
  codex: (home) => resolveCodexPaths(home).codexDir,
  cursor: (home) => resolveCursorPaths(home).cursorDir,
};

const under =
  (leaf: string) =>
  (agent: SurfaceAgentId) =>
  (home: string): string =>
    join(AGENT_ROOT[agent](home), leaf);

/**
 * Each agent's skills root: `~/.claude/skills`, `$CODEX_HOME/skills`,
 * `$CURSOR_HOME/skills`.
 *
 * Cursor has its own row even though it can read Claude's root: it reads that
 * root only when its third-party extensibility setting is on, which Harbor cannot
 * see. Worst case here is a duplicate, which dedupes by skill name; relying on
 * the Claude root could mean silence.
 */
export const SKILL_ROOT: Record<SurfaceAgentId, (home: string) => string> = {
  claude: under('skills')('claude'),
  codex: under('skills')('codex'),
  cursor: under('skills')('cursor'),
};

/** Each agent's documents root: `~/.claude/docs`, `$CODEX_HOME/docs`, `$CURSOR_HOME/docs`. */
export const DOCS_ROOT: Record<SurfaceAgentId, (home: string) => string> = {
  claude: under('docs')('claude'),
  codex: under('docs')('codex'),
  cursor: under('docs')('cursor'),
};

/**
 * Each agent's directory inside a checkout: `.claude/`, `.codex/`, `.cursor/`.
 *
 * Not derived from `AGENT_ROOT`: a home root honours `CODEX_HOME`, but a repo
 * root is a literal directory in the checkout, so `CODEX_HOME` must not move it.
 */
export const REPO_AGENT_DIR: Record<SurfaceAgentId, string> = {
  claude: '.claude',
  codex: '.codex',
  cursor: '.cursor',
};

/**
 * Each agent's skills directory inside a checkout.
 *
 * There is no shared repo root. Codex discovers `.codex/skills/` and
 * `.agents/skills/` but not `.claude/skills/`, so each agent gets its own
 * directory. `.agents/skills/` is avoided even though Codex reads it: it is a
 * vendor-neutral directory that other installers prune, and a vendor's own
 * directory is one Harbor can own.
 *
 * Codex resolves these by walking up from the working directory, so a repo root
 * reaches an agent started in a subdirectory. Harbor writes only at the repo root.
 */
export const REPO_SKILL_DIR: Record<SurfaceAgentId, string> = {
  claude: `${REPO_AGENT_DIR.claude}/skills`,
  codex: `${REPO_AGENT_DIR.codex}/skills`,
  // Cursor reads `.cursor/skills` and `.agents/skills` unconditionally, and
  // `.claude/skills` and `.codex/skills` only behind its third-party
  // extensibility setting. Same reasoning as the home root.
  cursor: `${REPO_AGENT_DIR.cursor}/skills`,
};

/**
 * What a human calls each agent. One spelling, so `doctor` and any surface that
 * grows a per-root line cannot drift into `Codex` vs `codex` vs `OpenAI Codex`.
 */
export const AGENT_LABEL: Record<AgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

export interface SkillRoot {
  readonly agent: SurfaceAgentId;
  readonly dir: string;
}

/**
 * The roots this machine should receive skills in.
 *
 *   1. Claude always. It is the root every existing manifest is in, and writing
 *      nothing because nothing was detected would look like a broken install.
 *   2. Every other agent when `detectAgents()` says it is present, and by no
 *      second rule, so `init` and `sync` agree on what present means.
 *   3. Any root already written to, detected or not. Uninstalling Codex must not
 *      strand files we own: the manifest authorises a prune, so a root that holds
 *      one must still be visited.
 */
export async function resolveSkillRoots(
  home: string = homedir(),
  presence?: AgentPresence
): Promise<SkillRoot[]> {
  return resolveRoots(SKILL_ROOT, home, presence ?? (await detectAgents(home)));
}

/**
 * The roots a checkout should receive skills in: the same three rules, on a base
 * that is not a home.
 *
 * Presence is a fact about the machine, never the repo: it is read from `home`,
 * so a repo that happens to contain a `.codex/` directory does not look like a
 * machine with Codex on it. A checkout therefore gets the agents of whoever wrote
 * it; rule 3 is what keeps that answer self-correcting.
 */
export async function resolveRepoSkillRoots(
  repoPath: string,
  opts: { readonly home?: string; readonly agents?: AgentPresence } = {}
): Promise<SkillRoot[]> {
  const home = opts.home ?? homedir();
  const present = opts.agents ?? (await detectAgents(home));
  // Derived from `REPO_SKILL_DIR`, never re-listed, so adding an agent is one edit.
  return resolveRoots(
    Object.fromEntries(
      (Object.keys(REPO_SKILL_DIR) as SurfaceAgentId[]).map((agent) => [
        agent,
        (repo: string) => join(repo, REPO_SKILL_DIR[agent]),
      ])
    ) as Record<SurfaceAgentId, (base: string) => string>,
    repoPath,
    present,
    markedSkillDirExists
  );
}

/**
 * The three rules, once - `base` is a home for the env lanes and a checkout for
 * the repo lane, and nothing below cares which.
 */
async function resolveRoots(
  registry: Record<SurfaceAgentId, (base: string) => string>,
  base: string,
  present: AgentPresence,
  /**
   * Rule 3's evidence, which differs by lane. A home root carries one manifest at
   * the root; a repo root carries one marker per skill directory. Asking the home
   * question of a repo root would answer no for a root full of our files.
   */
  wroteHere: (dir: string) => Promise<boolean> = rootManifestExists
): Promise<SkillRoot[]> {
  const roots: SkillRoot[] = [];
  for (const agent of Object.keys(registry) as SurfaceAgentId[]) {
    const dir = registry[agent](base);
    if (agent === 'claude' || present[agent]) {
      roots.push({ agent, dir });
      continue;
    }
    // Rule 3 - a claim here is a prune we still owe.
    if (await wroteHere(dir)) roots.push({ agent, dir });
  }
  return roots;
}

/** Home lane: one manifest, at the root. */
async function rootManifestExists(dir: string): Promise<boolean> {
  return (await findManifestFile(dir)) !== null;
}

/** Repo lane: any skill directory under the root carrying our marker. */
async function markedSkillDirExists(dir: string): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if ((await findManifestFile(join(dir, entry.name))) !== null) return true;
  }
  return false;
}

