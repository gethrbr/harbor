import { describe, expect, it } from 'vitest';

import type { KnowledgeItemView } from '../knowledge/contract.js';
import { EVERYWHERE, inPlace, kindOf, matchesSearch, mergeRules, noteFolder, placeOf, readersOf } from '../knowledge/merge.js';

function place(id: string, kind: KnowledgeItemView['source']['kind'], path: string, line: number): KnowledgeItemView {
  return {
    id,
    text: 'Run npm test before every push.',
    source: { kind, path, line },
    repoId: 'r-api',
    loadedBy: kind === 'claude-md' ? ['claude'] : ['codex'],
    heading: null,
    writtenAt: null,
    topic: 'Testing',
    usedCount: null,
    brokenCount: 0,
  };
}

const claude = place('c1', 'claude-md', '/Users/dev/code/shop-api/CLAUDE.md', 4);
const agents = place('a1', 'agents-md', '/Users/dev/code/shop-api/AGENTS.md', 5);
const cursor = place('k1', 'cursor-rule', '/Users/dev/code/shop-api/.cursor/rules/a.mdc', 2);

describe('the lead place of a rule written in several files', () => {
  // A scan lists AGENTS.md before CLAUDE.md (paths sorted); the server lists a
  // copy it just gave last. The lead, and so the row's id and the place
  // `harbor instructions` names first, must not follow whichever came last.
  it('is the same whatever order the places arrive in', () => {
    const orders = [
      [claude, agents, cursor],
      [agents, claude, cursor],
      [cursor, agents, claude],
    ];
    for (const items of orders) {
      const { rules, places } = mergeRules(items);
      expect(rules).toHaveLength(1);
      expect(rules[0]!.id).toBe('c1');
      expect(places.get('c1')!.map((p) => p.id)).toEqual(['c1', 'a1', 'k1']);
    }
  });

  it("still puts Harbor's own copy first", () => {
    const harbor: KnowledgeItemView = { ...place('h1', 'harbor', 'harbor://conventions/x', 0), repoId: 'r-api' };
    const { rules } = mergeRules([agents, claude, harbor]);
    expect(rules[0]!.id).toBe('h1');
  });
});

describe('where a row applies and which list it is on', () => {
  const note = (path: string, repoId: string | null = null): KnowledgeItemView => ({
    ...place('n1', 'claude-memory', path, 1),
    repoId,
  });
  const CLAUDE_DIR = ['', 'Users', 'dev', '.claude'].join('/');

  it('sorts each kind of source onto its list', () => {
    expect(kindOf('harbor')).toBe('harbor');
    expect(kindOf('skill')).toBe('skills');
    expect(kindOf('claude-memory')).toBe('notes');
    expect(kindOf('codex-memory')).toBe('notes');
    expect(kindOf('agents-md')).toBe('files');
  });

  it('names the folder a Claude memory note of no project belongs to', () => {
    expect(noteFolder(note(`${CLAUDE_DIR}/projects/-Users-dev/memory/a.md`))).toBe('your home folder');
    expect(noteFolder(note(`${CLAUDE_DIR}/projects/-Users-dev-scratch-x/memory/a.md`))).toBe('scratch-x');
    expect(noteFolder(note('/srv/claude/projects/other-slug/memory/a.md'))).toBe('other-slug');
    expect(noteFolder(note('/Users/dev/notes/a.md'))).toBeNull();
    // A note of a project, or anything that is not a Claude note, has no folder of its own.
    expect(noteFolder(note(`${CLAUDE_DIR}/projects/-Users-dev/memory/a.md`, 'r-api'))).toBeNull();
    expect(noteFolder(claude)).toBeNull();
  });

  it('places a row in its project, a note in its folder, and anything else everywhere', () => {
    expect(placeOf(claude)).toBe('r-api');
    expect(placeOf(note(`${CLAUDE_DIR}/projects/-Users-dev-tmp/memory/a.md`))).toBe('folder:tmp');
    expect(placeOf({ ...claude, repoId: null })).toBe(EVERYWHERE);
  });

  it('counts a file another project imports as in that project too', () => {
    const imported: KnowledgeItemView = { ...claude, importedBy: ['r-web'] };
    expect(inPlace(imported, 'r-api')).toBe(true);
    expect(inPlace(imported, 'r-web')).toBe(true);
    expect(inPlace(claude, 'r-web')).toBe(false);
    expect(inPlace({ ...claude, repoId: null }, EVERYWHERE)).toBe(true);
  });

  it('gives a Harbor rule to every agent and a file to the agents that load it', () => {
    expect(readersOf(claude, ['claude', 'codex', 'cursor'])).toEqual(['claude']);
    expect(readersOf({ ...claude, source: { kind: 'harbor', path: 'h', line: 0 } }, ['claude', 'codex'])).toEqual(['claude', 'codex']);
  });

  it('finds a row when every word is in its text, topic, path or project, in any case', () => {
    expect(matchesSearch(claude, '  ')).toBe(true);
    expect(matchesSearch(claude, 'NPM testing shop-api')).toBe(true);
    expect(matchesSearch(claude, 'r-api push')).toBe(true);
    expect(matchesSearch(claude, 'npm yarn')).toBe(false);
  });
});

describe('mergeRules', () => {
  it('merges the same words across spacing and case, keeps notes apart, and takes the worst broken count', () => {
    const loud: KnowledgeItemView = { ...agents, text: '  run NPM test   before every push. ', brokenCount: 3 };
    const n1 = place('n1', 'claude-memory', '/m/1.md', 1);
    const n2 = place('n2', 'claude-memory', '/m/2.md', 1);
    const { rules, ruleOf } = mergeRules([claude, loud, n1, n2]);
    expect(rules.map((rule) => rule.id)).toEqual(['c1', 'n1', 'n2']);
    expect(rules[0]!.loadedBy).toEqual(['claude', 'codex']);
    expect(rules[0]!.brokenCount).toBe(3);
    expect(ruleOf.get('a1')).toBe('c1');
  });

  it('keeps the same words in two projects as two rules', () => {
    const other: KnowledgeItemView = { ...agents, repoId: 'r-web' };
    expect(mergeRules([claude, other]).rules).toHaveLength(2);
  });

  it('says which agents read a rule only in its folder, and drops that when one reads it all', () => {
    const folder: KnowledgeItemView = { ...cursor, loadedBy: [], onlyInFolder: ['cursor'] };
    expect(mergeRules([claude, folder]).rules[0]!.onlyInFolder).toEqual(['cursor']);
    const read: KnowledgeItemView = { ...cursor, loadedBy: ['cursor'], onlyInFolder: ['cursor'] };
    const onClaude: KnowledgeItemView = { ...claude, onlyInFolder: ['cursor'] };
    expect('onlyInFolder' in mergeRules([onClaude, read]).rules[0]!).toBe(false);
  });
});
