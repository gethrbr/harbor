// `--project <name|path>`: the app's project picker in the terminal. A project
// typed back by name, id or folder, narrowed to what the picker shows.

import { homedir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { renderKnowledge, type KnowledgeResult } from '../commands/knowledge.js';
import type { KnowledgeItem, KnowledgeSnapshot } from '../knowledge/contract.js';
import { inProject, narrowSnapshot, resolveProject } from '../knowledge/project-filter.js';

const REPOS = [
  { id: 'r-health', name: 'myhealth', path: '/code/myhealth' },
  { id: 'r-docs', name: 'docs', path: join(homedir(), 'docs') },
];

const item = (id: string, repoId: string | null, path: string, over: Partial<KnowledgeItem> = {}): KnowledgeItem => ({
  id,
  text: id,
  source: { kind: 'claude-md', path, line: 1 },
  repoId,
  loadedBy: ['claude'],
  heading: null,
  writtenAt: null,
  ...over,
});

describe('resolveProject', () => {
  it('takes a name in any case, an id, or a folder', () => {
    expect(resolveProject(REPOS, 'MyHealth', { cwd: '/' })).toBe('r-health');
    expect(resolveProject(REPOS, 'r-docs', { cwd: '/' })).toBe('r-docs');
    expect(resolveProject(REPOS, '/code/myhealth/', { cwd: '/' })).toBe('r-health');
    expect(resolveProject(REPOS, '.', { cwd: '/code/myhealth' })).toBe('r-health');
    expect(resolveProject(REPOS, '~/docs', { cwd: '/' })).toBe('r-docs');
  });

  it('with no paths (the app summary), finds the folder by the files in it', () => {
    const named = REPOS.map(({ id, name }) => ({ id, name }));
    const items = [item('a', 'r-health', '/code/myhealth/CLAUDE.md'), item('b', 'r-docs', '/x/docs/AGENTS.md')];
    expect(resolveProject(named, '/code/myhealth', { cwd: '/', items })).toBe('r-health');
  });

  it('says which projects there are when none matches', () => {
    expect(() => resolveProject(REPOS, 'nowhere', { cwd: '/' })).toThrow(
      'Harbor\'s last scan has no project "nowhere". It has: docs, myhealth. Give its name or its folder.'
    );
    expect(() => resolveProject(REPOS, '/not/a/project', { cwd: '/' })).toThrow('no project "/not/a/project"');
  });
});

describe('inProject and narrowSnapshot', () => {
  const own = item('own', 'r-health', '/code/myhealth/CLAUDE.md');
  const imported = item('imp', 'r-docs', '/x/docs/CLAUDE.md', { importedBy: ['r-health'] });
  const other = item('other', 'r-docs', '/x/docs/AGENTS.md');
  const global = item('global', null, '/home/.claude/CLAUDE.md');

  it('counts what the picker counts: written there, or imported there', () => {
    expect([own, imported, other, global].filter((i) => inProject(i, 'r-health')).map((i) => i.id)).toEqual(['own', 'imp']);
  });

  it('narrows the scan to that project, and leaves the rest of the Mac out', () => {
    const snapshot = {
      version: 1,
      takenAt: '2026-12-07T10:00:00.000Z',
      agents: ['claude'],
      repos: REPOS,
      items: [own, imported, other, global],
      broken: [
        { itemId: 'own', agent: 'claude' },
        { itemId: 'other', agent: 'claude' },
      ],
      stale: [{ itemId: 'other', reason: 'gone' }],
      repoFacts: [{ repoId: 'r-health' }, { repoId: 'r-docs' }],
      context: [
        { agent: 'claude', repoId: 'r-health', parts: [] },
        { agent: 'claude', repoId: 'r-docs', parts: [] },
      ],
      sessions: { count: 3, days: 30 },
      files: [
        { path: '/code/myhealth/CLAUDE.md', text: 'x' },
        { path: '/x/docs/AGENTS.md', text: 'y' },
      ],
    } as unknown as KnowledgeSnapshot;
    const narrowed = narrowSnapshot(snapshot, 'r-health');
    expect(narrowed.repos.map((r) => r.id)).toEqual(['r-health']);
    expect(narrowed.items.map((i) => i.id)).toEqual(['own', 'imp']);
    expect(narrowed.broken).toHaveLength(1);
    expect(narrowed.stale).toHaveLength(0);
    expect(narrowed.context.map((c) => c.repoId)).toEqual(['r-health']);
    expect(narrowed.files?.map((f) => f.path)).toEqual(['/code/myhealth/CLAUDE.md']);
    expect(narrowed.sessions).toEqual(snapshot.sessions);
    // The full scan is untouched, for --send.
    expect(snapshot.items).toHaveLength(4);
  });

  it('harbor knowledge says it shows one project, and only then', () => {
    const snapshot = {
      agents: ['claude'],
      repos: [REPOS[0]],
      items: [own],
      broken: [],
      stale: [],
      context: [],
      sessions: { count: 0, days: 30 },
    } as unknown as KnowledgeSnapshot;
    const base: KnowledgeResult = { snapshot, skipped: [], sent: null };
    expect(renderKnowledge({ ...base, project: 'myhealth' })).toContain(
      'Project: myhealth only, as the app shows it with this project picked. Every project: drop --project.'
    );
    expect(renderKnowledge(base)).toContain('Repos: 1 repo from Harbor');
    expect(renderKnowledge(base)).not.toContain('Project:');
  });
});
