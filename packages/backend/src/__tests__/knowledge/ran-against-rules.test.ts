import type { Finding, KnowledgeItemView } from '@/knowledge/contract';
import { commandKey, ranAgainstRules } from '@/knowledge/ran-against-rules';

function broken(
  id: string,
  pattern: string,
  rule: { text: string; path: string; line: number },
  runs = 2
): Finding {
  return {
    id,
    kind: 'broken',
    repoId: 'r1',
    short: 's',
    question: 'q',
    why: 'w',
    evidence: [
      { text: rule.text, path: rule.path, line: rule.line },
      ...Array.from({ length: runs }, () => ({
        text: pattern,
        path: null,
        line: null,
        bad: true,
      })),
    ],
    proof: null,
    thinker: null,
    options: [
      {
        id: 'block',
        label: `Block ${pattern}`,
        detail: '',
        suggested: true,
        changes: [
          {
            type: 'guardrail',
            pattern,
            message: `This project's rules say: ${rule.text}`,
            repoId: 'r1',
            mode: 'block',
          },
        ],
      },
      {
        id: 'rule-only',
        label: 'Keep',
        detail: '',
        suggested: false,
        changes: [],
      },
    ],
    status: 'open',
  };
}

function item(
  path: string,
  line: number,
  brokenCount: number
): KnowledgeItemView {
  return {
    source: { path, line },
    brokenCount,
  } as unknown as KnowledgeItemView;
}

const RULE_A = { text: 'Never `git add -A`', path: '/r/CLAUDE.md', line: 3 };
const RULE_B = { text: 'Never pkill -f', path: '/r/AGENTS.md', line: 9 };

describe('ranAgainstRules', () => {
  it("takes each open broken finding's Block choice, most-run first, counted from the rule", () => {
    const ran = ranAgainstRules(
      [broken('f1', 'pkill -f', RULE_B), broken('f2', 'git add -A', RULE_A)],
      [item(RULE_A.path, RULE_A.line, 59), item(RULE_B.path, RULE_B.line, 13)]
    );
    expect(ran.map((r) => [r.command, r.times])).toEqual([
      ['git add -A', 59],
      ['pkill -f', 13],
    ]);
    expect(ran[0]?.option.id).toBe('block');
    expect(ran[0]?.finding.id).toBe('f2');
    expect(ran[0]?.rule).toBe('Never `git add -A`');
  });

  it('falls back to the quoted runs, skips closed findings, and keeps one row per command', () => {
    const done = { ...broken('f3', 'rm -rf', RULE_B), status: 'done' as const };
    const ran = ranAgainstRules(
      [
        broken('f1', 'git add -A', RULE_A, 3),
        broken('f2', 'git  add -A ', RULE_B, 5),
        done,
      ],
      []
    );
    expect(ran).toHaveLength(1);
    expect(ran[0]?.times).toBe(5);
  });

  it('compares two spellings of one command', () => {
    expect(commandKey('  Git  add -A ')).toBe('git add -a');
  });
});
