/**
 * Knowledge an agent never reads, or reads only part of: an AGENTS.md Claude
 * Code never reaches (`missed`), and what Codex, Claude's memory index and
 * Claude's skill list cut off (`cut`).
 */
import { buildFindings, SHOWN_KINDS } from '@/knowledge/build';
import {
  FINDING_KINDS,
  type Finding,
  findingListSchema,
  type KnowledgeItem,
  type KnowledgeSnapshot,
  type SkillUse,
} from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import {
  memoryIndexCut,
  MEMORY_INDEX_CHARS,
  withAgentsImport,
} from '@/knowledge/reach';

import { fakeHarbor, scratchHome } from './helpers';

const REPO = '/Users/dev/code/myhealth';
const AGENTS = `${REPO}/AGENTS.md`;
const CLAUDE = `${REPO}/CLAUDE.md`;
const MEMORY =
  '/Users/dev/.claude/projects/-Users-dev-code-myhealth/memory/MEMORY.md';

function rule(
  path: string,
  line: number,
  text: string,
  loadedBy: KnowledgeItem['loadedBy'],
  kind: KnowledgeItem['source']['kind'] = 'agents-md'
): KnowledgeItem {
  return {
    id: `${path}:${String(line)}`,
    text,
    source: { kind, path, line },
    repoId: 'myhealth',
    loadedBy,
    heading: null,
    writtenAt: null,
  };
}

function snapshot(
  items: KnowledgeItem[],
  files: Record<string, string>,
  extra: Partial<KnowledgeSnapshot> = {}
): KnowledgeSnapshot {
  return {
    version: 1,
    takenAt: '2026-12-07T12:00:00.000Z',
    agents: ['claude', 'codex'],
    repos: [{ id: 'myhealth', name: 'myhealth', path: REPO }],
    items,
    broken: [],
    stale: [],
    repoFacts: [],
    context: [],
    sessions: { count: 0, days: 30, byAgent: {} },
    files: Object.entries(files).map(([path, text]) => ({ path, text })),
    ...extra,
  };
}

async function build(
  snap: KnowledgeSnapshot,
  kinds: readonly Finding['kind'][] = FINDING_KINDS
): Promise<Finding[]> {
  const { findings } = await buildFindings(snap, {
    embed: () => Promise.resolve(null),
    judge: null,
    usage: new Map(),
    kinds,
  });
  return findingListSchema.parse(findings);
}

const AGENTS_TEXT = '# Rules\n\n- Use pnpm\n- Never push to main\n';
const AGENTS_RULES = [
  rule(AGENTS, 3, 'Use pnpm', ['codex']),
  rule(AGENTS, 4, 'Never push to main', ['codex']),
];

describe('missed: Claude never reads this AGENTS.md', () => {
  it('a CLAUDE.md that does not import AGENTS.md gets the import as its first line', async () => {
    const claudeText = '# Claude\n\nSee AGENTS.md for the rules.\n';
    const findings = await build(
      snapshot(
        [
          ...AGENTS_RULES,
          rule(
            CLAUDE,
            3,
            'See AGENTS.md for the rules.',
            ['claude'],
            'claude-md'
          ),
        ],
        { [AGENTS]: AGENTS_TEXT, [CLAUDE]: claudeText }
      )
    );
    const missed = findings.filter((f) => f.kind === 'missed');
    expect(missed).toHaveLength(1);
    const [finding] = missed;
    expect(finding!.short).toBe(
      "Claude Code never reads the 2 rules in myhealth's AGENTS.md"
    );
    expect(finding!.evidence.map((e) => e.text)).toEqual([
      'Use pnpm',
      'Never push to main',
    ]);
    const fix = finding!.options.find((o) => o.suggested)!;
    expect(fix.label).toBe('Make Claude read AGENTS.md');
    expect(fix.changes).toEqual([
      {
        type: 'file-edit',
        path: CLAUDE,
        before: claudeText,
        after: `@AGENTS.md\n${claudeText}`,
      },
    ]);
    // No em dashes in any copy.
    expect(JSON.stringify(finding)).not.toMatch(/\u2014/);
  });

  it('with no CLAUDE.md, the fix makes one with just the import', async () => {
    const findings = await build(
      snapshot(AGENTS_RULES, { [AGENTS]: AGENTS_TEXT })
    );
    const [finding] = findings.filter((f) => f.kind === 'missed');
    expect(finding!.options[0]!.changes).toEqual([
      { type: 'file-create', path: CLAUDE, text: '@AGENTS.md\n' },
    ]);
  });

  it('an AGENTS.md Claude already reads (imported or linked) is no finding', async () => {
    const findings = await build(
      snapshot(
        AGENTS_RULES.map((r) => ({ ...r, loadedBy: ['claude', 'codex'] })),
        { [AGENTS]: AGENTS_TEXT, [CLAUDE]: '@AGENTS.md\n' }
      )
    );
    expect(findings.filter((f) => f.kind === 'missed')).toEqual([]);
  });

  it('without Claude Code on the Mac there is nothing to miss', async () => {
    const findings = await build(
      snapshot(AGENTS_RULES, { [AGENTS]: AGENTS_TEXT }, { agents: ['codex'] })
    );
    expect(findings.filter((f) => f.kind === 'missed')).toEqual([]);
  });

  it('a CLAUDE.md the scan could not read is never written over', async () => {
    const findings = await build(
      snapshot(
        AGENTS_RULES,
        { [AGENTS]: AGENTS_TEXT },
        { skipped: [{ path: CLAUDE, reason: 'too-big', bytes: 300_000 }] }
      )
    );
    expect(findings.filter((f) => f.kind === 'missed')).toEqual([]);
  });

  it('keeps CRLF line ends', () => {
    expect(withAgentsImport('# A\r\nb\r\n')).toBe('@AGENTS.md\r\n# A\r\nb\r\n');
  });

  it('is shown by default', async () => {
    expect(SHOWN_KINDS).toEqual(expect.arrayContaining(['missed', 'cut']));
    const findings = await build(
      snapshot(AGENTS_RULES, { [AGENTS]: AGENTS_TEXT }),
      SHOWN_KINDS
    );
    expect(findings.map((f) => f.kind)).toContain('missed');
  });
});

describe('cut: Codex reads AGENTS.md only up to project_doc_max_bytes', () => {
  /** 100-byte lines, so the cut is easy to place. */
  const line = (n: number): string =>
    `- rule ${String(n).padStart(3, '0')} ${'x'.repeat(88)}`;

  function bigAgents(count: number): { text: string; items: KnowledgeItem[] } {
    const lines = Array.from({ length: count }, (_, i) => line(i + 1));
    return {
      text: `${lines.join('\n')}\n`,
      items: lines.map((l, i) => rule(AGENTS, i + 1, l.slice(2), ['codex'])),
    };
  }

  it('names the rules past the cut, on the rule', async () => {
    const { text, items } = bigAgents(10);
    const findings = await build(
      snapshot(items, { [AGENTS]: text }, { codexDocMaxBytes: 750 })
    );
    const [finding] = findings.filter((f) => f.kind === 'cut');
    expect(finding).toBeDefined();
    // Lines 1 to 7 end at byte 699, 799 is line 8: line 8 is cut partway, 9 and 10 are past it.
    expect(finding!.evidence.map((e) => e.line)).toEqual([8, 9, 10]);
    expect(finding!.evidence[0]!.note).toMatch(/cut off partway/);
    expect(finding!.evidence[1]!.note).toBe(
      'Codex reads only the first 0.7 KiB of AGENTS.md; this rule is past it'
    );
    expect(finding!.short).toBe(
      "Codex never reads the last 3 rules in myhealth's AGENTS.md"
    );
    const open = finding!.options.find((o) => o.open !== undefined)!;
    expect(open.label).toBe('Open AGENTS.md');
    expect(open.open).toBe(AGENTS);
    expect(open.changes).toEqual([{ type: 'none' }]);
  });

  it('says 32 KiB for the default', async () => {
    const { text, items } = bigAgents(400);
    const findings = await build(
      snapshot(items, { [AGENTS]: text }, { codexDocMaxBytes: 32_768 })
    );
    const [finding] = findings.filter((f) => f.kind === 'cut');
    expect(finding!.question).toContain('Codex reads only the first 32 KiB');
    // 40,000 bytes: lines 328 on hold bytes 32,700 and up.
    expect(finding!.evidence[0]!.line).toBe(328);
    expect(finding!.evidence).toHaveLength(73);
  });

  it('a file under the cap, or a snapshot without the cap, is no finding', async () => {
    const { text, items } = bigAgents(5);
    expect(
      (
        await build(
          snapshot(items, { [AGENTS]: text }, { codexDocMaxBytes: 32_768 })
        )
      ).filter((f) => f.kind === 'cut')
    ).toEqual([]);
    const big = bigAgents(400);
    expect(
      (await build(snapshot(big.items, { [AGENTS]: big.text }))).filter(
        (f) => f.kind === 'cut'
      )
    ).toEqual([]);
  });

  it('a folder AGENTS.md shares the budget with the files above it', async () => {
    const root = bigAgents(5);
    const nested = `${REPO}/web/AGENTS.md`;
    const nestedLines = Array.from({ length: 5 }, (_, i) => line(i + 1));
    const findings = await build(
      snapshot(
        [
          ...root.items,
          ...nestedLines.map((l, i) => ({
            ...rule(nested, i + 1, l.slice(2), []),
            onlyInFolder: ['codex' as const],
          })),
        ],
        { [AGENTS]: root.text, [nested]: `${nestedLines.join('\n')}\n` },
        { codexDocMaxBytes: 800 }
      )
    );
    const cut = findings.filter((f) => f.kind === 'cut');
    expect(cut).toHaveLength(1);
    // The root file takes 500 bytes, so web/AGENTS.md has 300: lines 4 and 5 are past.
    expect(cut[0]!.evidence.map((e) => [e.path, e.line])).toEqual([
      [nested, 4],
      [nested, 5],
    ]);
    expect(cut[0]!.evidence[0]!.note).toMatch(/from the project root down/);
  });
});

describe('cut: Claude Code loads MEMORY.md only up to 200 lines or 25,000 characters', () => {
  it('drops every line past 200', () => {
    const text = Array.from(
      { length: 230 },
      (_, i) => `- line ${String(i + 1)}`
    ).join('\n');
    expect(memoryIndexCut(text)).toEqual({ from: 201, by: 'lines' });
    expect(
      memoryIndexCut(text.split('\n').slice(0, 200).join('\n'))
    ).toBeNull();
  });

  it('cuts back to the last line break before character 25,000', () => {
    const long = `- ${'y'.repeat(998)}`; // 1,000 characters
    const text = Array.from({ length: 40 }, () => long).join('\n');
    // 24 lines and their breaks take 24,023 characters; the 25th line crosses 25,000.
    expect(memoryIndexCut(text)).toEqual({ from: 25, by: 'chars' });
    expect(MEMORY_INDEX_CHARS).toBe(25_000);
  });

  it('counts the blank lines the trim takes off the top', () => {
    const text = `\n\n${Array.from({ length: 201 }, (_, i) => `- ${String(i)}`).join('\n')}`;
    expect(memoryIndexCut(text)).toEqual({ from: 203, by: 'lines' });
  });

  it('lists the index lines past the limit, with an open option', async () => {
    const index = Array.from(
      { length: 203 },
      (_, i) => `- [Note ${String(i + 1)}](note-${String(i + 1)}.md) - a hook`
    ).join('\n');
    const findings = await build(snapshot([], { [MEMORY]: `${index}\n` }));
    const [finding] = findings.filter((f) => f.kind === 'cut');
    expect(finding!.evidence.map((e) => e.line)).toEqual([201, 202, 203]);
    expect(finding!.evidence[0]!.note).toBe(
      'Claude Code loads only the first 200 lines of MEMORY.md; this line is past it'
    );
    expect(finding!.options[0]!.open).toBe(MEMORY);
  });
});

describe('cut: Claude Code lists some skills by name only', () => {
  const skill = (name: string, cut: boolean): SkillUse => ({
    agent: 'claude',
    name,
    source: 'user',
    path: `/Users/dev/.claude/skills/${name}/SKILL.md`,
    plugin: null,
    repoId: null,
    tokens: cut ? 5 : 40,
    uses30: 0,
    override: null,
    ...(cut ? { descriptionCut: true } : {}),
  });

  it('names each skill that lost its description, and opens the settings', async () => {
    const findings = await build(
      snapshot(
        [],
        {},
        {
          skills: [
            skill('pdf', true),
            skill('deploy', false),
            skill('seo', true),
          ],
        }
      )
    );
    const [finding] = findings.filter((f) => f.kind === 'cut');
    expect(finding!.short).toBe('Claude Code lists 2 skills by name only');
    expect(finding!.evidence.map((e) => e.text)).toEqual(['pdf', 'seo']);
    expect(finding!.options[0]!.open).toBe('/Users/dev/.claude/settings.json');
  });

  it('no skill cut, no card', async () => {
    const findings = await build(
      snapshot([], {}, { skills: [skill('pdf', false)] })
    );
    expect(findings.filter((f) => f.kind === 'cut')).toEqual([]);
  });
});

describe('the fix through the server: decide, applied, History, undo', () => {
  let home: ReturnType<typeof scratchHome>;
  beforeEach(() => {
    home = scratchHome();
  });
  afterEach(() => home.restore());

  it('a new CLAUDE.md goes to the app, is recorded, and its undo takes it away', async () => {
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot(
      'user-1',
      snapshot(AGENTS_RULES, { [AGENTS]: AGENTS_TEXT })
    );
    const [finding] = (
      await service.findings('user-1', undefined, 'open')
    ).filter((f) => f.kind === 'missed');
    expect(finding).toBeDefined();
    const { changes } = await service.decide('user-1', finding!.id, 'import');
    expect(changes).toEqual([
      { type: 'file-create', path: CLAUDE, text: '@AGENTS.md\n' },
    ]);
    const { status, historyId } = await service.applied('user-1', finding!.id, {
      ok: true,
    });
    expect(status).toBe('done');
    const [entry] = await service.history('user-1');
    expect(entry!.id).toBe(historyId);
    expect(entry!.undo).toEqual([{ type: 'file-delete', path: CLAUDE }]);
    const undone = await service.undo('user-1', historyId!);
    expect(undone.changes).toEqual([{ type: 'file-delete', path: CLAUDE }]);
  });
});
