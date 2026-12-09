import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CLAUDE_MEMORY_INDEX_LINES, machineSources, memoryIndexed, type MachinePaths, type SourceFile } from '../knowledge/sources.js';
import { linkedNotes, noteMemoryType, noteTitle, wikiLinks } from '../knowledge/split.js';

describe('a memory note kind', () => {
  it('reads `type:` under `metadata:`', () => {
    expect(noteMemoryType('---\nname: a\ndescription: b\nmetadata:\n  type: feedback\n---\nbody\n')).toBe('feedback');
  });

  it('reads a top-level `type:`, quoted or not', () => {
    expect(noteMemoryType('---\nname: a\ntype: project\n---\nbody\n')).toBe('project');
    expect(noteMemoryType('---\ntype: "Reference"\n---\nbody\n')).toBe('reference');
  });

  it('is null without frontmatter, for an unknown kind, or for `type:` in the body', () => {
    expect(noteMemoryType('type: user\n')).toBeNull();
    expect(noteMemoryType('---\ntype: idea\n---\n')).toBeNull();
    expect(noteMemoryType('---\nname: a\n---\ntype: user\n')).toBeNull();
  });

  it('leaves the note title as it was: the description when the body has no heading', () => {
    expect(noteTitle('---\nname: a\ndescription: Never git stash\nmetadata:\n  type: feedback\n---\nBody line\n')?.text).toBe(
      'Never git stash'
    );
  });
});

describe('linkedNotes', () => {
  it('lists the same-folder notes a file links to', () => {
    expect(linkedNotes('- [A](a.md) - x\n- [B](./b.md#top)\n- [C](../c.md)\n- [D](https://x.dev/d.md)\n[[e]]\n')).toEqual([
      'a.md',
      'b.md',
    ]);
  });
});

describe('wikiLinks', () => {
  it('lists each [[slug]], without its alias or heading', () => {
    expect(wikiLinks('see [[never-stash]], [[Deploy Paused|the deploy]] and [[hub#more]]; not [x](y.md)')).toEqual([
      'never-stash',
      'Deploy Paused',
      'hub',
    ]);
  });
});

describe('memoryIndexed', () => {
  const file = (name: string, content: string): SourceFile => ({
    kind: 'claude-memory',
    path: `/m/${name}`,
    repoId: null,
    loaders: ['claude'],
    content,
    writtenAt: null,
  });

  it('says direct for an index link and transitive for a note reached through a hub, by [[slug]] or (file.md)', () => {
    const reach = memoryIndexed([
      file('MEMORY.md', '- [Hub](hub-git.md)\n- [[stash]]\n'),
      file('hub-git.md', '---\nname: hub-git\n---\n- [[never-pkill]]\n- [Pathspec](pathspec.md)\n'),
      file('stash.md', '# Stash\n'),
      file('no-pkill.md', '---\nname: never-pkill\n---\n# No pkill\n'),
      file('pathspec.md', '# Pathspec\n[[stash]]\n'),
      file('lost.md', '---\nname: lost\n---\n[[hub-git]]\n'),
    ]);
    expect(Object.fromEntries(reach)).toEqual({
      'hub-git.md': 'direct',
      'stash.md': 'direct',
      'no-pkill.md': 'transitive',
      'pathspec.md': 'transitive',
    });
  });
});

describe('machineSources, Claude memory notes', () => {
  let home = '';
  let paths: MachinePaths;
  const memory = (): string => join(paths.claudeDir, 'projects', '-Users-me-app', 'memory');
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, 'utf8');
  };
  const notes = async (): Promise<Record<string, unknown>> => {
    const { files } = await machineSources(paths, () => null);
    return Object.fromEntries(
      files.filter((file) => file.kind === 'claude-memory').map((file) => [file.path.slice(memory().length + 1), file.memoryNote])
    );
  };

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-memory-notes-')));
    paths = { home, claudeDir: join(home, '.claude'), codexDir: join(home, '.codex'), cursorDir: join(home, '.cursor') };
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('carries each note kind, and whether the index reaches it, directly or through a hub note', async () => {
    put(join(memory(), 'MEMORY.md'), '# Memory\n- [Stash](stash.md) - never\n- [Hub](hub.md) - more\n');
    put(join(memory(), 'stash.md'), '---\nname: stash\ndescription: Never git stash\nmetadata:\n  type: feedback\n---\nx\n');
    put(join(memory(), 'hub.md'), '---\ntype: reference\n---\n# Hub\n- [Deploy](deploy.md)\n');
    put(join(memory(), 'deploy.md'), '---\ntype: project\n---\n# Deploy is paused\n');
    put(join(memory(), 'orphan.md'), '---\ntype: user\n---\n# Roles\n');
    put(join(memory(), 'plain.md'), '# No frontmatter\n');

    expect(await notes()).toEqual({
      'MEMORY.md': undefined,
      'deploy.md': { type: 'project', indexed: true },
      'hub.md': { type: 'reference', indexed: true },
      'orphan.md': { type: 'user', indexed: false },
      'plain.md': { type: null, indexed: false },
      'stash.md': { type: 'feedback', indexed: true },
    });
  });

  // A null repo on a memory folder had read as "loaded in every project": on 2026-12-07 the Graph
  // put 135 notes from gone or home-folder projects under Everywhere for harbor.
  it("loads a project folder's notes only in its repo: with no repo found, no agent loads them", async () => {
    put(join(memory(), 'stash.md'), '# Never git stash\n');
    const other = join(paths.claudeDir, 'projects', '-Users-me-gone', 'memory', 'old.md');
    put(other, '# An old project\n');
    const { files } = await machineSources(paths, (project) => (project === '-Users-me-app' ? 'app' : null));
    const of = (path: string): SourceFile | undefined => files.find((file) => file.path === path);
    expect(of(join(memory(), 'stash.md'))).toMatchObject({ repoId: 'app', loaders: ['claude'] });
    expect(of(other)).toMatchObject({ repoId: null, loaders: [] });
  });

  it('counts only the index lines Claude Code loads', async () => {
    const filler = Array.from({ length: CLAUDE_MEMORY_INDEX_LINES }, (_, at) => `- line ${at}`).join('\n');
    put(join(memory(), 'MEMORY.md'), `- [Early](early.md)\n${filler}\n- [Late](late.md)\n`);
    put(join(memory(), 'early.md'), '# Early\n');
    put(join(memory(), 'late.md'), '# Late\n');

    const found = await notes();
    expect(found['early.md']).toEqual({ type: null, indexed: true });
    expect(found['late.md']).toEqual({ type: null, indexed: false });
  });

  it('counts only the first 25,000 characters Claude Code loads, cut at a line break', async () => {
    const long = Array.from({ length: 120 }, (_, at) => `- row ${at} ${'x'.repeat(250)}`).join('\n');
    put(join(memory(), 'MEMORY.md'), `- [Early](early.md)\n${long}\n- [Late](late.md)\n`);
    put(join(memory(), 'early.md'), '# Early\n');
    put(join(memory(), 'late.md'), '# Late\n');

    const found = await notes();
    expect(found['early.md']).toEqual({ type: null, indexed: true });
    expect(found['late.md']).toEqual({ type: null, indexed: false });
  });

  it('reaches no note in a folder without MEMORY.md, and survives a link loop', async () => {
    put(join(memory(), 'a.md'), '# A\n[B](b.md)\n');
    put(join(memory(), 'b.md'), '# B\n[A](a.md)\n');
    expect(await notes()).toEqual({ 'a.md': { type: null, indexed: false }, 'b.md': { type: null, indexed: false } });

    put(join(memory(), 'MEMORY.md'), '- [A](a.md)\n');
    expect(await notes()).toEqual({
      'MEMORY.md': undefined,
      'a.md': { type: null, indexed: true },
      'b.md': { type: null, indexed: true },
    });
  });
});
