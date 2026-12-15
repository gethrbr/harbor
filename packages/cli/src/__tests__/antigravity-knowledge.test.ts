// What the scan reads for Antigravity CLI (`agy`), as agy's own `agy-customizations`
// docs say it loads them: GEMINI.md and AGENTS.md in a repo and in `~/.gemini` and
// `~/.gemini/config`, rule files in `.agents/rules` and `~/.gemini/config/rules`, and
// skills in `.agents/skills` (and its other spellings) and `~/.gemini/config/skills`.
// Scratch HOME only.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { contextCosts } from '../knowledge/cost.js';
import { giveFilesOf } from '../knowledge/give-files.js';
import { antigravityAlwaysOn, skillLoaders } from '../knowledge/loads.js';
import { skillLists } from '../knowledge/skill-list.js';
import { machineSources, repoKind, repoSources, type MachinePaths } from '../knowledge/sources.js';

let home: string;
let repo: string;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const skill = (name: string): string => `---\nname: ${name}\ndescription: Use for ${name}.\n---\n\n# ${name}\n`;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-agy-knowledge-')));
  repo = join(home, 'code', 'app');
  mkdirSync(repo, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const machine = (): MachinePaths => ({
  home,
  claudeDir: join(home, '.claude'),
  codexDir: join(home, '.codex'),
  cursorDir: join(home, '.cursor'),
  geminiDir: join(home, '.gemini'),
});

describe('which files are Antigravity rules', () => {
  it('reads .agents/rules and its other spellings, not a rules folder anywhere else', () => {
    expect(repoKind('.agents/rules/style.md')).toBe('antigravity-rule');
    expect(repoKind('.agent/rules/style.md')).toBe('antigravity-rule');
    expect(repoKind('_agents/rules/style.md')).toBe('antigravity-rule');
    expect(repoKind('web/_agent/rules/style.md')).toBe('antigravity-rule');
    expect(repoKind('docs/rules/style.md')).toBeNull();
    expect(repoKind('.agents/rules/deep/style.md')).toBeNull();
    expect(repoKind('.agents/rules/notes.txt')).toBeNull();
  });

  it('says which rules go in every prompt by their trigger', () => {
    expect(antigravityAlwaysOn('# Style\n\n- Use tabs.\n')).toBe(true);
    expect(antigravityAlwaysOn('---\ntrigger: always_on\n---\n- Use tabs.\n')).toBe(true);
    expect(antigravityAlwaysOn('---\ntrigger: "model_decision"\ndescription: x\n---\n- Use tabs.\n')).toBe(false);
    expect(antigravityAlwaysOn('---\ntrigger: manual\n---\n- Use tabs.\n')).toBe(false);
  });

  it('counts Antigravity among the readers of the shared .agents/skills', () => {
    expect(skillLoaders('agents')).toContain('antigravity');
    expect(skillLoaders('antigravity')).toEqual(['antigravity']);
    expect(skillLoaders('home-agents')).not.toContain('antigravity');
  });
});

describe('a repo', () => {
  it('gives Antigravity AGENTS.md, GEMINI.md and its rules, whatever Gemini CLI reads', async () => {
    put(join(repo, 'AGENTS.md'), '- Run the tests first.\n');
    put(join(repo, 'GEMINI.md'), '- Keep answers short.\n');
    put(join(repo, 'AGENTS.override.md'), '- Codex only.\n');
    put(join(repo, 'CONTEXT.md'), '- Gemini only.\n');
    put(join(repo, '.agents', 'rules', 'style.md'), '---\ntrigger: always_on\n---\n- Use tabs.\n');
    put(join(repo, '.gemini', 'settings.json'), '{ "context": { "fileName": ["CONTEXT.md"] } }');
    put(join(repo, '.agents', 'skills', 'shared', 'SKILL.md'), skill('shared'));
    put(join(repo, '.agent', 'skills', 'own', 'SKILL.md'), skill('own'));

    const found = await repoSources({ id: 'app', path: repo }, home);
    const loaders = (name: string): readonly string[] =>
      found.files.find((file) => file.path === join(repo, ...name.split('/')))?.loaders ?? [];

    expect(loaders('AGENTS.md')).toContain('antigravity');
    // Gemini's settings name only CONTEXT.md: Gemini skips GEMINI.md, Antigravity reads it.
    expect(loaders('GEMINI.md')).toEqual(['antigravity']);
    expect(loaders('CONTEXT.md')).toEqual(['gemini']);
    expect(loaders('AGENTS.override.md')).not.toContain('antigravity');
    expect(loaders('.agents/rules/style.md')).toEqual(['antigravity']);
    expect(found.files.find((file) => file.path.endsWith('style.md'))?.kind).toBe('antigravity-rule');

    const skills = Object.fromEntries(found.skills.map((each) => [each.name, each.loaders]));
    expect(skills['shared']).toContain('antigravity');
    expect(skills['own']).toEqual(['antigravity']);
  });

  it("charges Antigravity's always-on files to each prompt, and leaves the rest out", async () => {
    put(join(repo, 'AGENTS.md'), '- Run the tests first.\n');
    put(join(repo, '.agents', 'rules', 'on.md'), '---\ntrigger: always_on\n---\n- Use tabs.\n');
    put(join(repo, '.agents', 'rules', 'picked.md'), '---\ntrigger: model_decision\n---\n- Only sometimes.\n');
    put(join(home, '.gemini', 'GEMINI.md'), '- Everywhere.\n');

    const costs = await contextCosts(['antigravity'], [{ id: 'app', name: 'app', path: repo }], machine(), () => 'app');
    const labels = costs.flatMap((cost) => cost.parts.map((part) => part.label));
    expect(labels).toEqual(['AGENTS.md', '.agents/rules', 'Your global GEMINI.md']);
  });
});

describe('this Mac', () => {
  it("reads agy's global rules files and skills, one file each, Gemini's shared with it", async () => {
    put(join(home, '.gemini', 'GEMINI.md'), '- Shared with Gemini CLI.\n');
    put(join(home, '.gemini', 'AGENTS.md'), '- Antigravity only here.\n');
    put(join(home, '.gemini', 'config', 'GEMINI.md'), '- From the config folder.\n');
    put(join(home, '.gemini', 'config', 'rules', 'b.md'), '- Rule b.\n');
    put(join(home, '.gemini', 'config', 'rules', 'a.md'), '- Rule a.\n');
    put(join(home, '.gemini', 'config', 'skills', 'deploy', 'SKILL.md'), skill('deploy'));

    const found = await machineSources(machine(), () => null);
    const byPath = new Map(found.files.map((file) => [file.path, file]));
    const at = (...parts: string[]): string => join(home, '.gemini', ...parts);

    expect(byPath.get(at('GEMINI.md'))).toMatchObject({ kind: 'gemini-md', loaders: ['gemini', 'antigravity'] });
    expect(byPath.get(at('AGENTS.md'))).toMatchObject({ kind: 'antigravity-rule', loaders: ['antigravity'], repoId: null });
    expect(byPath.get(at('config', 'GEMINI.md'))).toMatchObject({ kind: 'antigravity-rule', loaders: ['antigravity'] });
    expect(found.files.filter((file) => file.path.startsWith(at('config', 'rules'))).map((file) => file.path)).toEqual([
      at('config', 'rules', 'a.md'),
      at('config', 'rules', 'b.md'),
    ]);
    // Listed once each.
    expect(found.files.filter((file) => file.path === at('GEMINI.md'))).toHaveLength(1);
    expect(found.skills.find((each) => each.name === 'deploy')).toMatchObject({ loaders: ['antigravity'], repoId: null });
  });

  it("lists Antigravity's skills, its own folder and the repo's customization roots", async () => {
    put(join(home, '.gemini', 'config', 'skills', 'deploy', 'SKILL.md'), skill('deploy'));
    put(join(repo, '_agents', 'skills', 'review', 'SKILL.md'), skill('review'));
    const lists = await skillLists(['antigravity'], [{ id: 'app', name: 'app', path: repo }], machine());
    expect(lists.rows.map((row) => [row.agent, row.name, row.source, row.repoId])).toEqual([
      ['antigravity', 'deploy', 'user', null],
      ['antigravity', 'review', 'project', 'app'],
    ]);
  });

  it("gives a rule for every project to ~/.gemini/GEMINI.md and in a project to AGENTS.md", () => {
    const files = giveFilesOf(
      ['antigravity'],
      [{ id: 'app', name: 'app', path: '/u/code/app' }],
      { claudeDir: '/u/.claude', codexDir: '/u/.codex', geminiDir: '/elsewhere/.gemini', openCodeConfigDir: '/u/.config/opencode', antigravityDir: '/u/.gemini' },
      ['CONTEXT.md'],
      new Map()
    );
    expect(files).toEqual([
      { agent: 'antigravity', repoId: null, path: '/u/.gemini/GEMINI.md' },
      { agent: 'antigravity', repoId: 'app', path: '/u/code/app/AGENTS.md' },
    ]);
  });
});
