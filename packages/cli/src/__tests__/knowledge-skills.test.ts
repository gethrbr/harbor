// The skill list each agent carries in every prompt, on made-up skills in a scratch
// folder: what a row costs, which skills are listed, and how Claude Code's budget cuts it.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { indexCost } from '../context-budget.js';
import type { KnowledgeRepo } from '../knowledge/contract.js';
import {
  CLAUDE_DESCRIPTION_CHARS,
  fitList,
  readSkillMeta,
  skillLists,
  type ListedSkill,
} from '../knowledge/skill-list.js';
import type { MachinePaths } from '../knowledge/sources.js';

let root: string;
let paths: MachinePaths;
let repo: KnowledgeRepo;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

function skill(dir: string, name: string, frontmatter: string): void {
  put(join(dir, name, 'SKILL.md'), `---\n${frontmatter}\n---\n\n# ${name}\n`);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-knowledge-skills-')));
  paths = {
    home: root,
    claudeDir: join(root, 'claude'),
    codexDir: join(root, 'codex'),
    cursorDir: join(root, 'cursor'),
  };
  repo = { id: 'shop', name: 'shop', path: join(root, 'code', 'shop'), origin: null };
  mkdirSync(repo.path, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('a skill row', () => {
  it('reads the keys a row is made of, in the shapes skill files use', () => {
    expect(readSkillMeta('---\nname: pdf\ndescription: "Read PDFs"\nwhen_to_use: When a PDF is attached\n---\nbody')).toEqual({
      name: 'pdf',
      description: 'Read PDFs',
      whenToUse: 'When a PDF is attached',
      modelInvocable: true,
      firstLine: 'body',
    });
    expect(readSkillMeta('---\ndescription: >\n  Folded over\n  two lines\nname: x\n---\n').description).toBe('Folded over two lines');
    expect(readSkillMeta('---\ndescription: |\n  Kept\n  lines\n---\n').description).toBe('Kept\nlines');
    expect(readSkillMeta('---\ndescription: x\ndisable-model-invocation: true\n---\n').modelInvocable).toBe(false);
    expect(readSkillMeta('No frontmatter').description).toBe('');
    expect(readSkillMeta('\n\nNo frontmatter\nmore').firstLine).toBe('No frontmatter');
  });

  it('keeps every name and drops descriptions from the skills used least until the list fits', () => {
    const row = (name: string, full: number): ListedSkill => ({
      agent: 'claude',
      name,
      source: 'user',
      path: `/x/${name}`,
      plugin: null,
      repoId: null,
      fullTokens: full,
      nameTokens: 7,
    });
    const rows = [row('a', 100), row('b', 100), row('c', 100)];
    const uses: Record<string, number> = { a: 5, b: 0, c: 2 };
    const fitted = fitList(rows, 220, (each) => uses[each.name] ?? 0);
    // 300 is over 220: b goes first (unused), then 207 fits.
    expect(fitted.map((each) => [each.name, each.tokens])).toEqual([
      ['a', 100],
      ['b', 7],
      ['c', 100],
    ]);
    // A budget smaller than the names alone still lists every name.
    expect(fitList(rows, 1).map((each) => each.tokens)).toEqual([7, 7, 7]);
  });
});

describe("Claude Code's skill list", () => {
  it('counts description and when_to_use, cut at 1,536 characters, and lists only the skills Claude Code loads and may call', async () => {
    const skills = join(paths.claudeDir, 'skills');
    skill(skills, 'notes', 'name: notes\ndescription: Write notes\nwhen_to_use: After a meeting');
    skill(skills, 'long', `name: long\ndescription: ${'d'.repeat(2000)}`);
    skill(skills, 'manual', 'name: manual\ndescription: Only by hand\ndisable-model-invocation: true');
    // No description: Claude Code lists it under the first line of its text.
    skill(skills, 'bare', 'name: bare');
    // A flat file is not a skill to Claude Code.
    put(join(skills, 'flat.md'), '---\ndescription: Not loaded\n---\n');
    // A link into the home folder is read; one into a credential folder is not.
    skill(join(root, 'dotfiles'), 'linked', 'description: From dotfiles');
    skill(join(root, '.ssh'), 'key', 'description: Never read');
    symlinkSync(join(root, 'dotfiles', 'linked'), join(skills, 'linked'));
    symlinkSync(join(root, '.ssh', 'key'), join(skills, 'key'));

    const lists = await skillLists(['claude'], [repo], paths);
    expect(lists.rows.map((row) => [row.name, row.tokens])).toEqual([
      ['bare', indexCost('bare', '# bare')],
      ['linked', indexCost('linked', 'From dotfiles')],
      ['long', indexCost('long', 'd'.repeat(CLAUDE_DESCRIPTION_CHARS))],
      ['notes', indexCost('notes', 'Write notes After a meeting')],
    ]);
    expect(lists.cost('claude', repo.id)).toBe(lists.rows.reduce((sum, row) => sum + row.tokens, 0));
  });

  it('follows skillOverrides: name-only keeps the name, off and user-invocable-only cost nothing, and each row says its setting', async () => {
    const skills = join(paths.claudeDir, 'skills');
    skill(skills, 'quiet', 'description: Listed by name only');
    skill(skills, 'hidden', 'description: Never listed');
    skill(skills, 'gone', 'description: Turned off');
    skill(skills, 'plain', 'description: Listed whole');
    put(
      join(paths.claudeDir, 'settings.json'),
      JSON.stringify({ skillOverrides: { quiet: 'name-only', hidden: 'user-invocable-only', gone: 'off', plain: 'loud' } })
    );
    const lists = await skillLists(['claude'], [repo], paths);
    expect(lists.rows.map((row) => [row.name, row.tokens, row.override])).toEqual([
      ['gone', 0, 'off'],
      ['hidden', 0, 'user-invocable-only'],
      // Not a value Claude Code knows, so no setting.
      ['plain', indexCost('plain', 'Listed whole'), null],
      ['quiet', indexCost('quiet', ''), 'name-only'],
    ]);
    expect(lists.cost('claude', repo.id)).toBe(indexCost('plain', 'Listed whole') + indexCost('quiet', ''));
  });

  it("reads a project skill's setting from the project's settings.local.json over its settings.json and the user's", async () => {
    skill(join(repo.path, '.claude', 'skills'), 'deploy', 'description: Ship it');
    skill(join(repo.path, '.claude', 'skills'), 'lint', 'description: Check it');
    skill(join(paths.claudeDir, 'skills'), 'notes', 'description: Write notes');
    put(join(paths.claudeDir, 'settings.json'), JSON.stringify({ skillOverrides: { deploy: 'off', lint: 'off', notes: 'name-only' } }));
    put(join(repo.path, '.claude', 'settings.json'), JSON.stringify({ skillOverrides: { deploy: 'name-only' } }));
    put(join(repo.path, '.claude', 'settings.local.json'), JSON.stringify({ skillOverrides: { deploy: 'on' } }));
    const lists = await skillLists(['claude'], [repo], paths);
    expect(lists.rows.map((row) => [row.name, row.source, row.override])).toEqual([
      ['notes', 'user', 'name-only'],
      ['deploy', 'project', 'on'],
      ['lint', 'project', 'off'],
    ]);
  });

  it('carries no setting on a plugin skill, which Claude Code does not follow, and none for Codex', async () => {
    const install = join(paths.claudeDir, 'plugins', 'cache', 'tools');
    skill(join(install, 'skills'), 'fmt', 'description: Format code');
    put(
      join(paths.claudeDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'tools@market': [{ scope: 'user', installPath: install }] } })
    );
    put(join(paths.claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'tools@market': true }, skillOverrides: { 'tools:fmt': 'off', fmt: 'off' } }));
    skill(join(paths.codexDir, 'skills'), 'tidy', 'description: Tidy up');
    const lists = await skillLists(['claude', 'codex'], [repo], paths);
    const fmt = lists.rows.find((row) => row.name === 'tools:fmt');
    expect([fmt?.override, fmt?.tokens]).toEqual([null, indexCost('tools:fmt', 'Format code')]);
    expect('override' in (lists.rows.find((row) => row.name === 'tidy') ?? {})).toBe(false);
  });

  it("lists Claude Code's built-in skills first, as priced, and fits the rest in what they leave", async () => {
    const skills = join(paths.claudeDir, 'skills');
    skill(skills, 'mine', `description: ${'d'.repeat(400)}`);
    const builtIns = [
      { name: 'dataviz', tokens: 1_500 },
      { name: 'loop', tokens: 450 },
    ];
    // No window measured: the [1m] rule gives 200k, so 2,000 tokens.
    const lists = await skillLists(['claude'], [repo], paths, () => 0, { skills: builtIns, window: null });
    expect(lists.rows.map((row) => [row.name, row.source, row.path, row.tokens, row.override])).toEqual([
      ['dataviz', 'built-in', 'built-in:dataviz', 1_500, null],
      ['loop', 'built-in', 'built-in:loop', 450, null],
      // 1,950 of 2,000 spent: the user skill keeps its name alone.
      ['mine', 'user', join(skills, 'mine', 'SKILL.md'), indexCost('mine', ''), null],
    ]);
    expect(lists.cost('claude', repo.id)).toBe(1_500 + 450 + indexCost('mine', ''));
    expect(lists.claudeBudget).toBe(2_000);

    // A window /context measured wins over the model setting, either way.
    expect((await skillLists(['claude'], [repo], paths, () => 0, { skills: builtIns, window: 1_000_000 })).claudeBudget).toBe(10_000);
    put(join(paths.claudeDir, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }));
    expect((await skillLists(['claude'], [repo], paths, () => 0, { skills: [], window: 200_000 })).claudeBudget).toBe(2_000);
    // The probe failed: back to the [1m] rule.
    expect((await skillLists(['claude'], [repo], paths, () => 0, null)).claudeBudget).toBe(10_000);
  });

  it('fits the list in 1% of the window, 1M when the model setting asks for it', async () => {
    const skills = join(paths.claudeDir, 'skills');
    // 30 skills of about 380 tokens: about 11,400, over 2,000 and over 10,000.
    for (let at = 0; at < 30; at += 1) skill(skills, `s${String(at).padStart(2, '0')}`, `description: ${'w'.repeat(1500)}`);

    const small = await skillLists(['claude'], [repo], paths);
    const smallCost = small.cost('claude', repo.id) ?? 0;
    expect(smallCost).toBeLessThanOrEqual(2_000);
    expect(smallCost).toBeGreaterThan(1_600);
    // Every name is still there; most rows lost their description.
    expect(small.rows).toHaveLength(30);
    expect(small.rows.filter((row) => row.tokens === row.nameTokens).length).toBeGreaterThan(20);

    put(join(paths.claudeDir, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }));
    const large = await skillLists(['claude'], [repo], paths);
    const cost = large.cost('claude', repo.id) ?? 0;
    expect(cost).toBeLessThanOrEqual(10_000);
    expect(cost).toBeGreaterThan(9_000);
    expect([small.claudeBudget, large.claudeBudget]).toEqual([2_000, 10_000]);
    expect((await skillLists(['codex'], [repo], paths)).claudeBudget).toBeNull();
  });

  it('lists the skills of plugins turned on, as plugin:skill, for every project or only the one that turns them on', async () => {
    const cache = join(paths.claudeDir, 'plugins', 'cache', 'market');
    skill(join(cache, 'writer', '1.0.0', 'skills'), 'draft', 'name: draft\ndescription: Draft a post');
    skill(join(cache, 'linter', '1.0.0', 'skills'), 'lint', 'name: lint\ndescription: Lint the code');
    skill(join(cache, 'off', '1.0.0', 'skills'), 'never', 'name: never\ndescription: Not turned on');
    put(
      join(paths.claudeDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'writer@market': [{ scope: 'user', installPath: join(cache, 'writer', '1.0.0') }],
          'linter@market': [{ scope: 'project', projectPath: repo.path, installPath: join(cache, 'linter', '1.0.0') }],
          'off@market': [{ scope: 'user', installPath: join(cache, 'off', '1.0.0') }],
        },
      })
    );
    put(join(paths.claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'writer@market': true, 'off@market': false } }));
    put(join(repo.path, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'linter@market': true } }));
    skill(join(repo.path, '.claude', 'skills'), 'deploy', 'description: Deploy');

    const other: KnowledgeRepo = { id: 'other', name: 'other', path: join(root, 'code', 'other'), origin: null };
    mkdirSync(other.path, { recursive: true });
    const lists = await skillLists(['claude'], [repo, other], paths);
    expect(lists.rows.map((row) => [row.name, row.source, row.plugin, row.repoId])).toEqual([
      ['writer:draft', 'plugin', 'writer@market', null],
      ['deploy', 'project', null, 'shop'],
      ['linter:lint', 'plugin', 'linter@market', 'shop'],
    ]);
    const tokens = (name: string): number => lists.rows.find((row) => row.name === name)?.tokens ?? 0;
    expect(lists.cost('claude', 'shop')).toBe(tokens('writer:draft') + tokens('deploy') + tokens('linter:lint'));
    expect(lists.cost('claude', 'other')).toBe(tokens('writer:draft'));
  });
});

describe("Gemini CLI's and OpenCode's skill lists", () => {
  it('lists each from its own folders and the shared ones, the first copy of a name winning', async () => {
    const saved = { xdg: process.env['XDG_CONFIG_HOME'], dir: process.env['OPENCODE_CONFIG_DIR'] };
    delete process.env['XDG_CONFIG_HOME'];
    delete process.env['OPENCODE_CONFIG_DIR'];
    try {
      const withGemini: MachinePaths = { ...paths, geminiDir: join(root, '.gemini') };
      skill(join(root, '.gemini', 'skills'), 'deploy', 'description: Ship it');
      skill(join(root, '.agents', 'skills'), 'deploy', 'description: A second deploy');
      skill(join(root, '.agents', 'skills'), 'release', 'description: Cut a release');
      skill(join(root, '.config', 'opencode', 'skills'), 'review', 'description: Review a diff');
      skill(join(paths.claudeDir, 'skills'), 'tidy', 'description: Tidy up');
      skill(join(repo.path, '.gemini', 'skills'), 'db-migrate', 'description: Migrate');
      skill(join(repo.path, '.opencode', 'skills'), 'ship', 'description: Ship');
      skill(join(repo.path, '.claude', 'skills'), 'lint', 'description: Lint');
      const lists = await skillLists(['gemini', 'opencode'], [repo], withGemini);
      const of = (agent: string): string[] => lists.rows.filter((row) => row.agent === agent).map((row) => row.name).sort();
      expect(of('gemini')).toEqual(['db-migrate', 'deploy', 'release']);
      expect(lists.rows.find((row) => row.agent === 'gemini' && row.name === 'deploy')?.path).toBe(
        join(root, '.gemini', 'skills', 'deploy', 'SKILL.md')
      );
      // Claude Code's folders stay Claude Code's rows, not listed twice.
      expect(of('opencode')).toEqual(['deploy', 'release', 'review', 'ship']);
      expect(lists.cost('gemini', 'shop')).toBeGreaterThan(0);
      expect(lists.claudeBudget).toBeNull();
    } finally {
      if (saved.xdg !== undefined) process.env['XDG_CONFIG_HOME'] = saved.xdg;
      if (saved.dir !== undefined) process.env['OPENCODE_CONFIG_DIR'] = saved.dir;
    }
  });
});
