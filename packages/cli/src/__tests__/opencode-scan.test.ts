// What the knowledge scan says OpenCode reads: AGENTS.md everywhere, a CLAUDE.md only in a
// folder with no AGENTS.md, its global AGENTS.md (or the global CLAUDE.md when that is
// missing), and its own skills plus Claude's and the shared ones. Scratch HOME only.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { machineSources, repoSources } from '../knowledge/sources.js';

const KEYS = ['XDG_CONFIG_HOME', 'OPENCODE_CONFIG_DIR'] as const;
let saved: Record<string, string | undefined>;
let home: string;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-opencode-scan-')));
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(home, { recursive: true, force: true });
});

const paths = (): { home: string; claudeDir: string; codexDir: string; cursorDir: string } => ({
  home,
  claudeDir: join(home, '.claude'),
  codexDir: join(home, '.codex'),
  cursorDir: join(home, '.cursor'),
});

describe('the scan, for OpenCode', () => {
  it('gives it a repo CLAUDE.md only where the folder has no AGENTS.md', async () => {
    const repo = join(home, 'repo');
    put(join(repo, 'AGENTS.md'), '- root agents\n');
    put(join(repo, 'CLAUDE.md'), '- root claude\n');
    put(join(repo, 'web', 'CLAUDE.md'), '- web claude\n');
    put(join(repo, '.opencode', 'skills', 'ship', 'SKILL.md'), '---\nname: ship\ndescription: d\n---\n');
    put(join(repo, '.claude', 'skills', 'lint', 'SKILL.md'), '---\nname: lint\ndescription: d\n---\n');
    const { files, skills } = await repoSources({ id: 'r', path: repo }, home);
    const by = (rel: string): readonly string[] => files.find((file) => file.path === join(repo, rel))?.loaders ?? [];
    expect(by('AGENTS.md')).toContain('opencode');
    expect(by('CLAUDE.md')).not.toContain('opencode');
    expect(by(join('web', 'CLAUDE.md'))).toContain('opencode');
    expect(skills.find((skill) => skill.name === 'ship')?.loaders).toEqual(['opencode']);
    expect(skills.find((skill) => skill.name === 'lint')?.loaders).toEqual(['claude', 'opencode']);
  });

  it('reads its global AGENTS.md, and the global CLAUDE.md only without one', async () => {
    put(join(home, '.claude', 'CLAUDE.md'), '- claude global\n');
    const without = await machineSources(paths(), () => null);
    expect(without.files.find((file) => file.kind === 'global-claude-md')?.loaders).toEqual(['claude', 'opencode']);

    put(join(home, '.config', 'opencode', 'AGENTS.md'), '- opencode global\n');
    put(join(home, '.config', 'opencode', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: d\n---\n');
    const withOwn = await machineSources(paths(), () => null);
    expect(withOwn.files.find((file) => file.kind === 'global-claude-md')?.loaders).toEqual(['claude']);
    const own = withOwn.files.find((file) => file.path === join(home, '.config', 'opencode', 'AGENTS.md'));
    expect(own).toMatchObject({ kind: 'global-agents-md', loaders: ['opencode'] });
    expect(withOwn.skills.find((skill) => skill.name === 'deploy')?.loaders).toEqual(['opencode']);
  });
});
