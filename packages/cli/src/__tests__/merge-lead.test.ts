import { describe, expect, it } from 'vitest';

import type { KnowledgeItemView } from '../knowledge/contract.js';
import { mergeRules } from '../knowledge/merge.js';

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
