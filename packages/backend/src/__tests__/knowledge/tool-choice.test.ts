/**
 * The tool-choice check: which tool a rule picks for a job, and which pairs
 * of rules pick different ones. No model, no key.
 */
import { buildFindings } from '@/knowledge/build';
import { FINDING_KINDS, type KnowledgeItem } from '@/knowledge/contract';
import { choices, toolClashes } from '@/knowledge/tool-choice';

import { fixtureSnapshot } from './helpers';

function rule(
  id: string,
  text: string,
  repoId: string | null = 'web'
): KnowledgeItem {
  return {
    id,
    text,
    source: {
      kind: 'claude-md',
      path: `/r/${repoId ?? 'home'}/CLAUDE.md`,
      line: 1,
    },
    repoId,
    loadedBy: ['claude'],
    heading: null,
    writtenAt: null,
  };
}

const pick = (text: string): Record<string, string> =>
  Object.fromEntries(choices(text));

describe('choices', () => {
  it('reads the tool a rule picks for each job', () => {
    expect(pick('Tests run on vitest')).toEqual({
      'running tests': 'vitest',
    });
    expect(pick('Run the tests with jest')).toEqual({
      'running tests': 'jest',
    });
    expect(pick('Use pnpm for installs')).toEqual({
      'installing packages': 'pnpm',
    });
    expect(pick('pnpm for installs')).toEqual({
      'installing packages': 'pnpm',
    });
    expect(pick('Node 20 is the supported runtime')).toEqual({
      'the Node version': 'Node 20',
    });
    expect(pick('Every route validates its body with zod')).toEqual({
      'checking input': 'zod',
    });
  });

  it('does not count a tool the rule turns down', () => {
    expect(pick('Use pnpm. Never run npm install in this repo.')).toEqual({
      'installing packages': 'pnpm',
    });
    expect(pick('Package manager: pnpm (not npm, not yarn)')).toEqual({
      'installing packages': 'pnpm',
    });
    expect(pick('npm install is forbidden')).toEqual({});
    expect(pick('Prefer vitest over jest')).toEqual({
      'running tests': 'vitest',
    });
    expect(pick('Use pnpm instead of yarn')).toEqual({
      'installing packages': 'pnpm',
    });
  });

  it('reads no choice from a rule that compares two tools or notes a move', () => {
    expect(pick('Vitest starts faster than jest on this repo')).toEqual({});
    expect(pick('We migrated from jest to vitest in March')).toEqual({});
  });

  it('does not read pnpm as npm, vitest as vite, or node_modules as Node', () => {
    expect(pick('Use pnpm, then vite build')).toEqual({
      'installing packages': 'pnpm',
    });
    expect(pick('Never commit node_modules')).toEqual({});
  });

  it('reads no choice from a command shown as an example', () => {
    expect(pick('Run linter: `npm run lint`')).toEqual({});
    expect(pick('Tests run on vitest: pnpm test')).toEqual({
      'running tests': 'vitest',
    });
  });

  it('reads no choice from a clause that only applies sometimes', () => {
    expect(pick('If the project uses yarn, run yarn install')).toEqual({});
    expect(pick('When you touch the API, use zod')).toEqual({});
  });

  it("reads a Node version only when the rule states it as the project's own", () => {
    expect(pick('The app runs on Node 22')).toEqual({
      'the Node version': 'Node 22',
    });
    expect(pick('Node 20 fetch cannot reach the proxy')).toEqual({});
  });
});

describe('toolClashes', () => {
  it('leaves out memory notes: they are what an agent wrote down, not a choice', () => {
    const note: KnowledgeItem = {
      ...rule('b', 'Use jest'),
      source: { kind: 'claude-memory', path: '/m/memory/note.md', line: 1 },
    };
    expect(toolClashes([rule('a', 'Use vitest'), note])).toEqual([]);
  });

  it('finds two rules in one repo that pick different tools for a job', () => {
    const [clash, ...rest] = toolClashes([
      rule('a', 'Tests run on vitest'),
      rule('b', 'Run the tests with jest'),
    ]);
    expect(rest).toEqual([]);
    expect(clash?.jobs).toEqual([
      { label: 'running tests', a: 'vitest', b: 'jest' },
    ]);
  });

  it('does not count "npm install is forbidden" against "use pnpm"', () => {
    expect(
      toolClashes([
        rule('a', 'npm install is forbidden'),
        rule('b', 'Use pnpm'),
      ])
    ).toEqual([]);
    expect(
      toolClashes([
        rule('a', 'Use pnpm. Never run npm install in this repo.'),
        rule('b', 'Package manager: pnpm (not npm, not yarn)'),
      ])
    ).toEqual([]);
  });

  it('does not count a rule that compares two tools', () => {
    expect(
      toolClashes([
        rule('a', 'Vitest starts faster than jest on this repo'),
        rule('b', 'Run the tests with jest'),
      ])
    ).toEqual([]);
  });

  it('does not count a migration note', () => {
    expect(
      toolClashes([
        rule('a', 'We migrated from jest to vitest in March'),
        rule('b', 'Tests run on vitest'),
      ])
    ).toEqual([]);
  });

  it('keeps rules in different repos apart, and lets a machine-wide rule meet every repo', () => {
    expect(
      toolClashes([
        rule('a', 'Use prisma', 'api'),
        rule('b', 'Use drizzle', 'web'),
      ])
    ).toEqual([]);
    expect(
      toolClashes([
        rule('a', 'Use prisma', null),
        rule('b', 'Use drizzle', 'web'),
      ])
    ).toHaveLength(1);
  });

  it('shows a rule that disagrees with many rules once per job', () => {
    const clashes = toolClashes([
      rule('a', 'Use pnpm'),
      rule('b', 'Run pnpm lint before a commit'),
      rule('c', 'E2E tests run with pnpm e2e'),
      rule('d', 'Install with npm ci'),
    ]);
    expect(clashes).toHaveLength(1);
    expect(clashes[0]?.b.id).toBe('d');
  });
});

describe('the conflict check on the four-agent fixture', () => {
  it('finds Copilot told jest against the vitest rule, with both lines as evidence, and nothing else', async () => {
    const { findings } = await buildFindings(fixtureSnapshot('multi'), {
      embed: async () => null,
      judge: null,
      usage: new Map(),
      kinds: FINDING_KINDS,
    });
    const conflicts = findings.filter((f) => f.kind === 'conflict');
    expect(conflicts).toHaveLength(1);
    const [conflict] = conflicts;
    expect(conflict?.short).toBe(
      'Copilot is told jest, Claude Code and Cursor vitest'
    );
    expect(conflict?.evidence.map((e) => [e.text, e.path, e.line])).toEqual([
      [
        'Tests run on vitest: pnpm test',
        '/Users/dev/code/shop-web/CLAUDE.md',
        12,
      ],
      [
        'Run the tests with jest: npm run test',
        '/Users/dev/code/shop-web/.github/copilot-instructions.md',
        4,
      ],
    ]);
    expect(conflict?.thinker).toBeNull();
    expect(conflict?.options.map((o) => o.label)).toEqual([
      'Use vitest',
      'Use jest',
      'Keep both',
    ]);
  });
});
