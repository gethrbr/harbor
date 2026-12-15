// What Gemini CLI's and OpenCode's own settings make the scan read: Gemini's
// `context.fileName` (user and repo settings), OpenCode's `instructions` list, and the
// shared user skills root `~/.agents/skills`. Scratch HOME only.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  geminiContextNamesIn,
  globRegExp,
  instructionMatches,
  openCodeInstructionsIn,
  parseJsoncObject,
} from '../knowledge/agent-settings.js';
import {
  INSTRUCTION_FOLDER_GLOB,
  INSTRUCTION_OUTSIDE_REPO,
  INSTRUCTION_URL,
  machineSources,
  repoSources,
  type MachinePaths,
} from '../knowledge/sources.js';

const KEYS = ['XDG_CONFIG_HOME', 'OPENCODE_CONFIG_DIR'] as const;
let saved: Record<string, string | undefined>;
let home: string;
let repo: string;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-agent-settings-')));
  repo = join(home, 'code', 'app');
  mkdirSync(repo, { recursive: true });
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(home, { recursive: true, force: true });
});

const machine = (extra: Partial<MachinePaths> = {}): MachinePaths => ({
  home,
  claudeDir: join(home, '.claude'),
  codexDir: join(home, '.codex'),
  cursorDir: join(home, '.cursor'),
  geminiDir: join(home, '.gemini'),
  ...extra,
});

describe('reading the settings', () => {
  it("takes Gemini's fileName as a string or a list, trimmed, plain names only", () => {
    expect(geminiContextNamesIn({ context: { fileName: ' AGENTS.md ' } })).toEqual(['AGENTS.md']);
    expect(geminiContextNamesIn({ context: { fileName: ['AGENTS.md', 'GEMINI.md', 'docs/x.md', ''] } })).toEqual([
      'AGENTS.md',
      'GEMINI.md',
    ]);
    expect(geminiContextNamesIn({ context: { fileName: [] } })).toBeNull();
    expect(geminiContextNamesIn({ context: {} })).toBeNull();
    expect(geminiContextNamesIn(null)).toBeNull();
  });

  it('reads JSONC with comments and trailing commas, and says nothing for a broken file', () => {
    expect(parseJsoncObject('{\n  // mine\n  "a": [1, 2,],\n}\n')).toEqual({ a: [1, 2] });
    expect(parseJsoncObject('{ "url": "http://x//y" }')).toEqual({ url: 'http://x//y' });
    expect(parseJsoncObject('{ broken')).toBeNull();
    expect(parseJsoncObject('[1]')).toBeNull();
  });

  it("keeps OpenCode's instructions entries as written, strings only", () => {
    expect(openCodeInstructionsIn({ instructions: ['docs/*.md', 3, ' ~/rules.md '] })).toEqual(['docs/*.md', '~/rules.md']);
    expect(openCodeInstructionsIn({ instructions: 'docs/x.md' })).toEqual([]);
  });

  it('matches globs the way OpenCode names files', () => {
    expect(globRegExp('docs/*.md').test('docs/style.md')).toBe(true);
    expect(globRegExp('docs/*.md').test('docs/a/style.md')).toBe(false);
    expect(globRegExp('**/RULES.md').test('RULES.md')).toBe(true);
    expect(globRegExp('**/RULES.md').test('a/b/RULES.md')).toBe(true);
    expect(globRegExp('rules/{a,b}.md').test('rules/b.md')).toBe(true);
    expect(globRegExp('a.md').test('aXmd')).toBe(false);
    expect(instructionMatches('./CONTRIBUTING.md', 'CONTRIBUTING.md')).toBe(true);
    expect(instructionMatches('CONTRIBUTING.md', 'docs/CONTRIBUTING.md')).toBe(false);
  });
});

describe("Gemini's context file names, in the scan", () => {
  it('reads AGENTS.md for Gemini when the user settings name it, and leaves a GEMINI.md they drop unread', async () => {
    put(join(home, '.gemini', 'settings.json'), '{ "context": { "fileName": ["AGENTS.md"] } }');
    put(join(repo, 'AGENTS.md'), '- Use vitest.\n');
    put(join(repo, 'GEMINI.md'), '- Old rules.\n');
    const { files } = await repoSources({ id: 'r', path: repo }, home, [], false, { geminiNames: ['AGENTS.md'] });
    const loaders = (name: string): readonly string[] => files.find((file) => file.path === join(repo, name))?.loaders ?? [];
    expect(loaders('AGENTS.md')).toContain('gemini');
    expect(files.find((file) => file.path === join(repo, 'GEMINI.md'))?.kind).toBe('gemini-md');
    expect(loaders('GEMINI.md')).not.toContain('gemini');
  });

  it("reads a custom name as a GEMINI.md, and lets the repo's own settings win", async () => {
    put(join(repo, '.gemini', 'settings.json'), '{\n  // this repo\n  "context": { "fileName": "CONTEXT.md" }\n}\n');
    put(join(repo, 'CONTEXT.md'), '- Deploy from main.\n');
    put(join(repo, 'AGENTS.md'), '- Use vitest.\n');
    const { files } = await repoSources({ id: 'r', path: repo }, home, [], false, { geminiNames: ['AGENTS.md'] });
    const context = files.find((file) => file.path === join(repo, 'CONTEXT.md'));
    expect(context?.kind).toBe('gemini-md');
    expect(context?.loaders).toEqual(['gemini']);
    expect(files.find((file) => file.path === join(repo, 'AGENTS.md'))?.loaders).not.toContain('gemini');
  });

  it('reads GEMINI.md for Gemini by default', async () => {
    put(join(repo, 'GEMINI.md'), '- Be brief.\n');
    const { files } = await repoSources({ id: 'r', path: repo }, home);
    // Antigravity reads GEMINI.md by name too.
    expect(files.find((file) => file.path === join(repo, 'GEMINI.md'))?.loaders).toEqual(['gemini', 'antigravity']);
  });

  it('reads the global files under the names the settings give', async () => {
    put(join(home, '.gemini', 'GEMINI.md'), '- global gemini\n');
    put(join(home, '.gemini', 'AGENTS.md'), '- global agents\n');
    const { files } = await machineSources(machine({ geminiNames: ['AGENTS.md'] }), () => null);
    // Antigravity reads both by name, whatever Gemini's settings say.
    expect(files.find((file) => file.path === join(home, '.gemini', 'AGENTS.md'))?.loaders).toEqual(['gemini', 'antigravity']);
    expect(files.find((file) => file.path === join(home, '.gemini', 'GEMINI.md'))?.loaders).toEqual(['antigravity']);
  });
});

describe("OpenCode's instructions, in the scan", () => {
  it("reads a repo's files its own config and the global config name, for OpenCode only", async () => {
    put(join(repo, 'opencode.jsonc'), '{\n  // rules\n  "instructions": ["docs/*.md", "https://example.com/rules.md", "~/secret.md"],\n}\n');
    put(join(repo, 'docs', 'style.md'), '- Prefer named exports.\n');
    put(join(repo, 'docs', 'deep', 'other.md'), '- Not matched.\n');
    put(join(repo, 'CONTRIBUTING.md'), '- Sign your commits.\n');
    put(join(repo, 'AGENTS.md'), '- Use vitest.\n');
    const { files, skipped } = await repoSources({ id: 'r', path: repo }, home, [], false, {
      openCodeInstructions: ['CONTRIBUTING.md', 'AGENTS.md'],
    });
    const file = (rel: string): (typeof files)[number] | undefined => files.find((f) => f.path === join(repo, rel));
    expect(file('docs/style.md')?.loaders).toEqual(['opencode']);
    expect(file('CONTRIBUTING.md')?.loaders).toEqual(['opencode']);
    expect(file('docs/deep/other.md')).toBeUndefined();
    // Already a rules file: OpenCode is added, nothing read twice.
    expect(files.filter((f) => f.path === join(repo, 'AGENTS.md'))).toHaveLength(1);
    expect(file('AGENTS.md')?.loaders).toContain('opencode');
    expect(skipped).toEqual(
      expect.arrayContaining([
        { path: 'https://example.com/rules.md', reason: INSTRUCTION_URL },
        { path: '~/secret.md', reason: INSTRUCTION_OUTSIDE_REPO },
      ])
    );
  });

  it('reads the global entries by ~/ path and by a pattern in one folder, and says why it skips the rest', async () => {
    put(join(home, 'rules', 'team.md'), '- Review before merge.\n');
    put(join(home, 'rules', 'more', 'deep.md'), '- deep\n');
    put(join(home, 'notes', 'a.md'), '- note a\n');
    put(join(home, 'notes', 'b.txt'), 'not markdown\n');
    const { files, skipped } = await machineSources(
      machine({ openCodeInstructions: ['~/rules/team.md', `${join(home, 'notes')}/*`, '~/rules/*/deep.md', 'https://x.dev/r.md'] }),
      () => null
    );
    expect(files.find((file) => file.path === join(home, 'rules', 'team.md'))?.loaders).toEqual(['opencode']);
    expect(files.find((file) => file.path === join(home, 'notes', 'a.md'))?.loaders).toEqual(['opencode']);
    expect(files.some((file) => file.path === join(home, 'notes', 'b.txt'))).toBe(false);
    expect(files.some((file) => file.path.endsWith('deep.md'))).toBe(false);
    expect(skipped.map((s) => s.reason)).toEqual(expect.arrayContaining([INSTRUCTION_FOLDER_GLOB, INSTRUCTION_URL]));
  });

  it('adds OpenCode to a global file it already lists, without reading it twice', async () => {
    put(join(home, '.config', 'opencode', 'AGENTS.md'), '- oc global\n');
    const { files } = await machineSources(machine({ openCodeInstructions: ['~/.config/opencode/AGENTS.md'] }), () => null);
    expect(files.filter((file) => file.path === join(home, '.config', 'opencode', 'AGENTS.md'))).toHaveLength(1);
  });
});

describe('the shared user skills root', () => {
  it('lists ~/.agents/skills as read by OpenCode and Gemini', async () => {
    put(join(home, '.agents', 'skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: Cut a release.\n---\nTag it.\n');
    const { skills } = await machineSources(machine(), () => null);
    expect(skills.find((skill) => skill.name === 'release')?.loaders).toEqual(['opencode', 'gemini']);
  });
});
