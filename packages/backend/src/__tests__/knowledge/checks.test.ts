/**
 * The checks on the shared fixtures: what each kind finds, what it offers,
 * and that every finding it builds keeps the contract.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildFindings, SHOWN_KINDS } from '@/knowledge/build';
import { commandPattern, shareSaid } from '@/knowledge/checks';
import { cutRulesFile } from '@/knowledge/cut';
import {
  FINDING_KINDS,
  type Finding,
  findingListSchema,
  type KnowledgeItem,
  type KnowledgeSnapshot,
  type SkillSourceCost,
  type SkillUse,
} from '@/knowledge/contract';
import type { Embed } from '@/knowledge/similarity';
import { editLines } from '@/knowledge/text';

import { fixtureSnapshot, withFiles } from './helpers';

const FIXTURES = join(__dirname, '..', '..', 'knowledge', '__fixtures__');

/** The full text of every file the fixtures' file edits start from. */
function fixtureFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const mode of ['multi', 'solo']) {
    const findings = JSON.parse(
      readFileSync(join(FIXTURES, `findings.${mode}.json`), 'utf8')
    ) as Finding[];
    for (const finding of findings) {
      for (const option of finding.options) {
        for (const change of option.changes) {
          if (change.type === 'file-edit') files[change.path] ??= change.before;
        }
      }
    }
  }
  return files;
}

const noVectors: Embed = async () => null;

async function build(
  snapshot: KnowledgeSnapshot,
  embed: Embed = noVectors,
  judge: ((a: string, b: string) => Promise<boolean | null>) | null = null
): Promise<Finding[]> {
  const { findings } = await buildFindings(snapshot, {
    embed,
    judge,
    usage: new Map(),
    kinds: FINDING_KINDS,
  });
  return findingListSchema.parse(findings);
}

const byKind = (findings: Finding[], kind: Finding['kind']): Finding[] =>
  findings.filter((f) => f.kind === kind);

describe('knowledge checks', () => {
  describe('on the four-agent fixture', () => {
    let findings: Finding[];
    const snapshot = withFiles(fixtureSnapshot('multi'), fixtureFiles());

    beforeAll(async () => {
      findings = await build(snapshot);
    });

    it('writes every card in plain words, with no file paths or line numbers in the sentences', async () => {
      const solo = await build(
        withFiles(fixtureSnapshot('solo'), fixtureFiles())
      );
      // "Agent" is the word (decided 2026-12-06); "helper" is not.
      const jargon =
        /\b(helpers?|repos?|repository|tokens?|prompts?|context|guardrails?|MCP|snapshots?|sessions?)\b/i;
      for (const finding of [...findings, ...solo]) {
        const sentences = [
          finding.short,
          finding.question,
          finding.why,
          finding.proof ?? '',
          ...finding.options.flatMap((o) => [o.label, o.detail]),
          ...finding.evidence.map((e) => e.note ?? ''),
        ];
        for (const sentence of sentences) {
          // File names like AGENTS.md are names, not jargon.
          // File names like AGENTS.md and quoted rules are the person's own words.
          const ours = sentence
            .replace(/"[^"]*"/g, '')
            .replace(/[\w.-]+\.mdc?\b/g, '');
          expect(ours).not.toMatch(jargon);
          expect(sentence).not.toMatch(/\/Users\/|\bline \d/);
        }
        // Options start with a verb, so none starts with a pronoun or a name.
        for (const o of finding.options) {
          expect(o.label).not.toMatch(/^(It|They|Both|The)\b/);
        }
      }
    });

    it('keeps the contract and gives every finding a way to change nothing', () => {
      expect(findings.length).toBeGreaterThan(0);
      for (const finding of findings) {
        expect(finding.status).toBe('open');
        expect(
          finding.options.some((o) => o.changes.every((c) => c.type === 'none'))
        ).toBe(true);
        expect(JSON.stringify(finding)).not.toMatch(/—/);
        expect(finding.options.filter((o) => o.suggested)).toHaveLength(1);
        // No model ran, so no finding names a thinker.
        expect(finding.thinker).toBeNull();
      }
    });

    it('finds the ignored npm install rule and offers a guardrail', () => {
      const [broken] = byKind(findings, 'broken');
      expect(broken?.short).toBe(
        // The forbid sentence the scanner sent, not the whole rule.
        '"Never run npm install in this repo." was ignored 4 times'
      );
      const block = broken?.options.find((o) => o.id === 'block');
      expect(block?.suggested).toBe(true);
      expect(block?.changes).toEqual([
        expect.objectContaining({
          type: 'guardrail',
          pattern: 'npm install',
          mode: 'block',
          repoId: 'shop-web',
        }),
      ]);
      expect(broken?.evidence.filter((e) => e.bad)).toHaveLength(4);
    });

    it('finds the stale Node line and rewrites it to the repo version', () => {
      const [stale] = byKind(findings, 'stale');
      expect(stale?.proof).toContain('.nvmrc says 24');
      const update = stale?.options.find((o) => o.id === 'update');
      const edit = update?.changes[0];
      expect(edit?.type).toBe('file-edit');
      if (edit?.type !== 'file-edit') return;
      expect(edit.path).toBe('/Users/dev/code/shop-web/AGENTS.md');
      expect(edit.after).toContain('- Node 24 is the supported runtime');
      expect(edit.after).not.toContain('Node 20');
    });

    it('finds the rule Cursor reads twice, and removes no copy another agent needs', () => {
      const doubles = byKind(findings, 'double');
      const bugFix = doubles.find((f) => f.short.includes('Every bug fix'));
      expect(bugFix?.short).toMatch(/^Cursor reads/);
      // CLAUDE.md's copy is Claude Code's only one, so there is nothing safe to remove.
      expect(bugFix?.options.map((o) => o.id)).toEqual(['leave']);
    });

    it('makes one share card per repo, its rules grouped by the agents that miss them', async () => {
      const shares = byKind(findings, 'share');
      expect(shares.map((f) => f.repoId).sort()).toEqual(
        [null, 'docs', 'shop-api', 'shop-web'].sort()
      );
      const web = shares.find((f) => f.repoId === 'shop-web');
      expect(web?.short).toBe('152 rules only some of your agents know');
      // The heading names the rules, the project and who has them: no "They".
      expect(web?.question).toMatch(
        /^152 shop-web rules (reach only .+|don't reach every agent)\. Send them to .+\?$/
      );
      // Each line says who misses it, and lines missed by the same agents sit together.
      const notes = web?.evidence.map((e) => e.note) ?? [];
      expect(notes[0]).toBe('Codex and Copilot never see it');
      const runs = notes.filter((n, i) => i === 0 || n !== notes[i - 1]);
      expect(new Set(runs).size).toBe(runs.length);
      // Rules files only: a note Claude wrote itself is not offered to the rest.
      expect(web?.evidence.some((e) => e.path?.includes('/memory/'))).toBe(
        false
      );
      // "Every bug fix" reaches Codex and Copilot through AGENTS.md already.
      expect(
        web?.evidence.some((e) => e.text.startsWith('Every bug fix'))
      ).toBe(false);
      expect(web?.options.map((o) => [o.id, o.label])).toEqual([
        ['send', 'Send them to Claude Code, Codex, Cursor and Copilot'],
        ['pick', 'Let me pick'],
        ['keep', 'Keep them where they are'],
      ]);
      const send = web?.options.find((o) => o.id === 'send');
      // Real files (decided 2026-12-09): each rule goes into the file the
      // agents that miss it read, one edit per file, and nothing to Harbor
      // when every agent keeps a file there.
      expect(
        send?.changes.map((c) => (c.type === 'file-edit' ? c.path : c.type))
      ).toEqual([
        // A copy only Cursor or only Copilot read moves into AGENTS.md,
        // which they read too: left there, it would be read twice.
        '/Users/dev/code/shop-web/.cursor/rules/tooling.mdc',
        '/Users/dev/code/shop-web/.github/copilot-instructions.md',
        '/Users/dev/code/shop-web/AGENTS.md',
        '/Users/dev/code/shop-web/CLAUDE.md',
      ]);
      expect(send?.detail).toBe(
        'Adds them to AGENTS.md and CLAUDE.md, which Claude Code, Codex, Cursor and Copilot read. They move out of tooling.mdc and copilot-instructions.md, so no agent reads them twice. Undo puts everything back.'
      );
      // A file Harbor cannot write (no text, no file the agent reads) sends
      // the rules to Harbor, as before.
      const api = shares.find((f) => f.repoId === 'shop-api');
      const apiSend = api?.options.find((o) => o.id === 'send');
      expect(apiSend?.changes.every((c) => c.type === 'harbor-rule')).toBe(
        true
      );
      expect(apiSend?.detail).toMatch(/from Harbor/);
    });

    it('makes one double finding per repeated rule, not one per pair', () => {
      const doubles = byKind(findings, 'double');
      const items = doubles.flatMap((f) =>
        f.evidence.map((e) => `${e.path}:${e.line}`)
      );
      expect(new Set(items).size).toBe(items.length);
    });

    it('flags a file read before every message past 2,000 tokens, in pages, with no claim about use', () => {
      const cost = byKind(findings, 'cost').find(
        (f) => f.short === 'CLAUDE.md is about 4 pages long'
      );
      expect(cost?.question).toBe(
        'Claude Code and Cursor read all of it before every message you send. Does it all need to be there?'
      );
      // No past-chats count: the snapshot counts chats for the whole Mac, not per project.
      expect(cost?.evidence[0]?.text).toBe('202 lines, about 4 pages');
      expect(byKind(findings, 'cost').map((f) => f.short)).toContain(
        'The notes Claude wrote itself are about 2 pages long'
      );
      // Nothing measured use of these rules, so nothing says they are unused.
      expect(cost?.proof).toBeNull();
      expect(cost?.options.map((o) => [o.id, o.label])).toEqual([
        ['cut', 'Cut it to under 1 page'],
        ['keep', 'Leave it as it is'],
      ]);
      expect(JSON.stringify(byKind(findings, 'cost'))).not.toMatch(
        /unused|never used/i
      );
    });

    it('offers to move unused rules only when their use was measured', async () => {
      const claudeMd = snapshot.items.filter(
        (i) => i.source.path === '/Users/dev/code/shop-web/CLAUDE.md'
      );
      const usage = new Map(
        claudeMd.map((i, n) => [i.id, { last30: n < 4 ? 0 : 2, last60: 2 }])
      );
      const { findings: measured } = await buildFindings(snapshot, {
        embed: noVectors,
        judge: null,
        usage,
        kinds: FINDING_KINDS,
      });
      const cost = measured.find(
        (f) => f.kind === 'cost' && f.short.startsWith('CLAUDE.md')
      );
      expect(cost?.proof).toBe(
        '142 of the 146 rules Harbor can count were used in the last 30 days.'
      );
      expect(cost?.options.map((o) => o.id)).toEqual([
        'cut',
        'keep',
        'move-unused',
      ]);
      expect(cost?.options.filter((o) => o.suggested).map((o) => o.id)).toEqual(
        ['cut']
      );
    });

    it('offers no file rewrite when the scanner sent no file text', async () => {
      const bare = await build({
        ...fixtureSnapshot('multi'),
        files: undefined,
      });
      const changes = bare.flatMap((f) => f.options.flatMap((o) => o.changes));
      expect(changes.some((c) => c.type === 'file-edit')).toBe(false);
      expect(byKind(bare, 'stale')[0]?.options.map((o) => o.id)).toEqual([
        'right',
      ]);
    });
  });

  describe('on the Claude-only fixture', () => {
    it('shares nothing: there is no other agent', async () => {
      const findings = await build(fixtureSnapshot('solo'));
      expect(byKind(findings, 'share')).toEqual([]);
    });

    it('finds the memory note that names a folder the repo no longer has', async () => {
      const findings = await build(fixtureSnapshot('solo'));
      const [memory] = byKind(findings, 'memory-stale');
      expect(memory?.short).toBe(
        '1 of the notes Claude wrote itself is out of date'
      );
      expect(memory?.evidence[0]?.text).toBe(
        'Use the old checkout flow in /legacy'
      );
      const remove = memory?.options.find((o) => o.id === 'delete-stale');
      expect(remove?.changes).toEqual([
        {
          type: 'file-delete',
          path: expect.stringMatching(/memory\/.+\.md$/) as unknown as string,
        },
      ]);
    });

    it('does not hold a note Claude wrote itself against a rules file', async () => {
      // The note says jest and CLAUDE.md says vitest, but a note is what
      // Claude wrote down, not a rule it was given.
      const findings = await build(fixtureSnapshot('solo'));
      expect(byKind(findings, 'conflict')).toEqual([]);
    });

    it('asks the classifier about close pairs only when there is a key', async () => {
      const asked: string[] = [];
      const squash = 'Squash commits when you merge a branch';
      const keepAll = 'Keep every commit of a branch in the history';
      const judge = async (a: string, b: string): Promise<boolean> => {
        asked.push(`${a} | ${b}`);
        return (a + b).includes('Squash') && (a + b).includes('Keep every');
      };
      const base = fixtureSnapshot('solo');
      const item = (id: string, text: string, line: number): KnowledgeItem => ({
        id,
        text,
        source: {
          kind: 'claude-md',
          path: '/Users/dev/code/docs/CLAUDE.md',
          line,
        },
        repoId: 'docs',
        loadedBy: ['claude'],
        heading: 'Git',
        writtenAt: null,
      });
      const snapshot: KnowledgeSnapshot = {
        ...base,
        items: [item('s1', squash, 2), item('k2', keepAll, 3)],
        broken: [],
        stale: [],
        context: [],
      };
      // Close in meaning, far apart in wording: only vectors bring them together.
      const embed: Embed = async (texts) =>
        texts.map((t) => (t === squash ? [1, 0] : [0.6, 0.8]));
      const [conflict] = byKind(
        await build(snapshot, embed, judge),
        'conflict'
      );
      expect(conflict?.thinker).toEqual({ by: 'api-key', calls: 1 });
      expect(asked).toHaveLength(1);
      expect(byKind(await build(snapshot, embed, null), 'conflict')).toEqual(
        []
      );
    });
  });

  describe('conflicts with no key', () => {
    it('finds a rule and its negation by wording alone', async () => {
      const base = fixtureSnapshot('solo');
      const item = (id: string, text: string, line: number): KnowledgeItem => ({
        id,
        text,
        source: {
          kind: 'claude-md',
          path: '/Users/dev/code/docs/CLAUDE.md',
          line,
        },
        repoId: 'docs',
        loadedBy: ['claude'],
        heading: 'Git',
        writtenAt: null,
      });
      const snapshot: KnowledgeSnapshot = {
        ...base,
        items: [
          item('a1', 'Push straight to main after review', 2),
          item('b2', 'Never push straight to main after review', 3),
        ],
        broken: [],
        stale: [],
        context: [],
      };
      const [conflict] = byKind(await build(snapshot), 'conflict');
      expect(conflict?.thinker).toBeNull();
      expect(conflict?.short).toBe('Two rules disagree about git');
      expect(byKind(await build(snapshot), 'double')).toEqual([]);
    });
  });

  describe('duplicates with vectors', () => {
    it('groups rules the model scores as one, and keeps the copy every agent reads', async () => {
      const snapshot = withFiles(fixtureSnapshot('multi'), fixtureFiles());
      const pnpm = new Set([
        'Use pnpm. Never run npm install in this repo.',
        'Always use pnpm for installs',
      ]);
      const embed: Embed = async (texts) =>
        texts.map((t, i) => {
          const v = new Array<number>(64).fill(0);
          v[pnpm.has(t) ? 0 : 1 + (i % 63)] = 1;
          return v;
        });
      const findings = await build(snapshot, embed);
      const double = byKind(findings, 'double').find((f) =>
        f.short.includes('pnpm')
      );
      expect(double?.short).toBe(
        'Cursor reads "Use pnpm. Never run npm install in..." 2 times'
      );
      const keep = double?.options.find((o) => o.id === 'keep-one');
      const edit = keep?.changes[0];
      expect(edit?.type === 'file-edit' && edit.path).toBe(
        '/Users/dev/code/shop-web/.cursor/rules/tooling.mdc'
      );
      expect(edit?.type === 'file-edit' && edit.after).toBe(
        '# Tooling\n- Run pnpm lint before a commit\n'
      );
    });
  });
});

describe('what counts as a double', () => {
  const MEMORY = '/Users/dev/.claude/projects/-Users-dev-code-shop-web/memory';
  const OTHER = '/Users/dev/.claude/projects/-Users-dev-code-shop-api/memory';
  const item = (
    id: string,
    text: string,
    kind: KnowledgeItem['source']['kind'],
    path: string,
    line = 1
  ): KnowledgeItem => ({
    id,
    text,
    source: { kind, path, line },
    repoId: 'shop-web',
    loadedBy: ['claude'],
    heading: null,
    writtenAt: null,
  });
  /** Every text in a group gets the same vector, so the model calls them one rule. */
  const groups = (...sets: string[][]): Embed => {
    return async (texts) =>
      texts.map((t, i) => {
        const v = new Array<number>(64).fill(0);
        const g = sets.findIndex((set) => set.includes(t));
        v[g >= 0 ? g : 10 + (i % 50)] = 1;
        return v;
      });
  };
  const doubles = async (
    items: KnowledgeItem[],
    embed: Embed
  ): Promise<Finding[]> =>
    byKind(await build({ ...fixtureSnapshot('solo'), items }, embed), 'double');

  it('finds two notes in one memory folder that say the same thing', async () => {
    const a = 'Run the checkout test alone, it is flaky in parallel';
    const b = 'The checkout test is flaky in parallel, run it alone';
    const found = await doubles(
      [
        item('a', a, 'claude-memory', `${MEMORY}/a.md`),
        item('b', b, 'claude-memory', `${MEMORY}/b.md`),
      ],
      groups([a, b])
    );
    expect(found).toHaveLength(1);
  });

  it('skips skills, an index line against its own note, and notes Claude never loads together', async () => {
    const rule = 'Keep commits small and focused';
    const found = await doubles(
      [
        item(
          'skill',
          rule,
          'skill',
          '/Users/dev/.claude/skills/commits/SKILL.md'
        ),
        item('index', rule, 'claude-memory', `${MEMORY}/MEMORY.md`, 3),
        item('note', rule, 'claude-memory', `${MEMORY}/commits.md`),
        // Same project on purpose: only the folder keeps it apart.
        item('far', rule, 'claude-memory', `${OTHER}/commits.md`),
      ],
      groups([rule])
    );
    // A skill describes itself, MEMORY.md sums up its own notes on purpose,
    // and two memory folders are never loaded in one chat.
    expect(found).toEqual([]);
  });

  // Clean install, 2026-12-09: `harbor init` copied CLAUDE.md into Harbor, and
  // every copied rule came back as "Written twice" against its own line.
  it('skips a Harbor rule copied in from the very file it is matched against', async () => {
    const rule = 'Use early returns to reduce nesting';
    const file = '/Users/dev/code/shop-web/CLAUDE.md';
    const harbor = (id: string, copiedFrom?: string): KnowledgeItem => ({
      ...item(id, rule, 'harbor', `harbor:${id}`),
      source: { kind: 'harbor', path: `harbor:${id}`, line: null },
      ...(copiedFrom ? { copiedFrom } : {}),
    });

    const copied = await doubles(
      [item('file', rule, 'claude-md', file), harbor('copy', 'CLAUDE.md')],
      groups([rule])
    );
    expect(copied).toEqual([]);

    // Written by hand, or copied from another file: still a second copy.
    const byHand = await doubles(
      [item('file', rule, 'claude-md', file), harbor('typed')],
      groups([rule])
    );
    expect(byHand).toHaveLength(1);
    const elsewhere = await doubles(
      [item('file', rule, 'claude-md', file), harbor('other', 'AGENTS.md')],
      groups([rule])
    );
    expect(elsewhere).toHaveLength(1);
  });

  // E2E proof, 2026-12-07: 520 notes "old fact 1" to "old fact 520" were one double, and
  // Keep one copy would have deleted 519 different notes.
  it('does not call two rules a double when they say different numbers', async () => {
    const texts = [
      'Use Node 18 for this service',
      'Use Node 20 for this service',
      'old fact 1',
      'old fact 10',
    ];
    const found = await doubles(
      texts.map((text, i) =>
        item(`n${i}`, text, 'claude-memory', `${MEMORY}/n${i}.md`)
      ),
      groups(texts)
    );
    expect(found).toEqual([]);
    // The same numbers, in another order of words, are still one rule.
    const same = [
      'Keep components under 200 lines',
      'Components stay under 200 lines',
    ];
    expect(
      await doubles(
        same.map((text, i) =>
          item(`s${i}`, text, 'claude-memory', `${MEMORY}/s${i}.md`)
        ),
        groups(same)
      )
    ).toHaveLength(1);
  });

  it('does not call two rules a double when one bans what the other says to do', async () => {
    const ban = 'Never use prisma db push in development';
    const allow = 'Use prisma db push in development as a workaround';
    const found = await doubles(
      [
        item('ban', ban, 'claude-md', '/Users/dev/code/shop-web/CLAUDE.md'),
        item('allow', allow, 'claude-memory', `${MEMORY}/drift.md`),
      ],
      groups([ban, allow])
    );
    expect(found).toEqual([]);
  });
});

describe('the build', () => {
  it('shows only the kinds that passed the hand check unless asked for every kind', async () => {
    const { findings } = await buildFindings(fixtureSnapshot('multi'), {
      embed: noVectors,
      judge: null,
      usage: new Map(),
    });
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => SHOWN_KINDS.includes(f.kind))).toBe(true);
  });

  it('embeds each distinct text once, and not again on the next build', async () => {
    const snapshot = fixtureSnapshot('multi');
    const asked: string[][] = [];
    const embed: Embed = async (texts) => {
      asked.push(texts);
      return texts.map(() => [1, 0]);
    };
    await build(snapshot, embed);
    await build(snapshot, embed);
    expect(asked).toHaveLength(1);
    const distinct = new Set(snapshot.items.map((i) => i.text));
    expect(asked[0]).toHaveLength(distinct.size);
  });

  it('makes one cost card per file or folder, however many projects read it', async () => {
    const costs = byKind(await build(fixtureSnapshot('multi')), 'cost');
    const paths = costs.map((f) => f.evidence[0]?.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('never says an agent that reads a file only in its folder never sees its rules', async () => {
    const snapshot = fixtureSnapshot('multi');
    const share = byKind(await build(snapshot), 'share').find((f) =>
      f.evidence.some((e) => e.note?.includes('Codex'))
    );
    const target = share?.evidence.find((e) => e.note?.includes('Codex'));
    if (!target) throw new Error('no share card with Codex missing');
    const nested: KnowledgeSnapshot = {
      ...snapshot,
      items: snapshot.items.map((i) =>
        i.source.path === target.path && i.text === target.text
          ? { ...i, onlyInFolder: ['codex'] }
          : i
      ),
    };
    const after = byKind(await build(nested), 'share')
      .flatMap((f) => f.evidence)
      .find((e) => e.path === target.path && e.text === target.text);
    expect(after?.note ?? '').not.toContain('Codex');
  });
});

describe('broken, with the sentence that forbids', () => {
  it('quotes the forbid sentence, not the note title, and blocks only what comes after the ban', async () => {
    const base = fixtureSnapshot('solo');
    const note: KnowledgeItem = {
      id: 'note-tsc',
      text: 'The CLI has two tsconfigs',
      source: {
        kind: 'claude-memory',
        path: '/Users/dev/.claude/projects/-Users-dev-code-shop-web/memory/tsc.md',
        line: 1,
      },
      repoId: 'shop-web',
      loadedBy: ['claude'],
      heading: null,
      writtenAt: null,
    };
    const forbid =
      'Run `pnpm typecheck` for the CLI, never `npx tsc --noEmit`.';
    const run = (n: number): (typeof base.broken)[number] => ({
      itemId: note.id,
      command: `cd packages/cli && pnpm typecheck && npx tsc --noEmit`,
      at: null,
      sessionId: `s${n}`,
      agent: 'claude',
      branch: null,
      forbid,
    });
    const findings = await build({
      ...base,
      items: [...base.items, note],
      broken: [run(1), run(2)],
    });
    const card = byKind(findings, 'broken').find((f) =>
      f.evidence.some((e) => e.path?.endsWith('tsc.md'))
    );
    expect(card?.short).toBe(
      '"Run `pnpm typecheck` for the CLI,..." was ignored 2 times'
    );
    expect(card?.evidence[0]?.text).toBe(forbid);
    expect(card?.options[0]?.label).toBe('Block npx tsc');
  });

  it('blocks exactly the command the rule bans, flags and all, never the bare program', async () => {
    // Real data: "Never `git add -A`" became "Block git add", which would stop
    // every git add every agent runs.
    const base = fixtureSnapshot('solo');
    const note: KnowledgeItem = {
      id: 'note-add',
      text: 'Shared tree',
      source: {
        kind: 'claude-memory',
        path: '/Users/dev/.claude/projects/-Users-dev-code-shop-web/memory/add.md',
        line: 1,
      },
      repoId: 'shop-web',
      loadedBy: ['claude'],
      heading: null,
      writtenAt: null,
    };
    const forbid = 'Never `git add -A` in this tree.';
    const run = (n: number): (typeof base.broken)[number] => ({
      itemId: note.id,
      command: 'git add -A',
      at: null,
      sessionId: `s${n}`,
      agent: 'claude',
      branch: null,
      forbid,
      banned: 'git add -A',
    });
    const findings = await build({
      ...base,
      items: [...base.items, note],
      broken: [run(1), run(2)],
    });
    const card = byKind(findings, 'broken').find((f) =>
      f.evidence.some((e) => e.path?.endsWith('add.md'))
    );
    expect(card?.question).toMatch(/^Claude Code ran git add -A 2 times/);
    expect(card?.options[0]?.label).toBe('Block git add -A');
    const change = card?.options[0]?.changes[0];
    expect(change?.type === 'guardrail' && change.pattern).toBe('git add -A');
  });
});

describe('the cut', () => {
  const file = [
    '# shop',
    'A shop for socks.',
    '',
    '## Commands',
    '- `pnpm dev` starts the app',
    '',
    '## Style',
    '- Name files in kebab-case',
    '- Prefer named exports',
    '- Never use default exports in lib/',
    '- Keep components small',
    '',
    '## Notes',
    '- One line only',
    '',
  ].join('\n');

  it('keeps the opening, commands, bans and short sections, and moves the rest one rule each', () => {
    const { after, moved } = cutRulesFile(file);
    expect(after).toContain('A shop for socks.');
    expect(after).toContain('`pnpm dev` starts the app');
    expect(after).toContain('- Never use default exports in lib/');
    expect(after).toContain('## Notes\n- One line only');
    expect(after).not.toContain('kebab-case');
    expect(moved).toEqual([
      'Style: Name files in kebab-case',
      'Style: Prefer named exports',
      'Style: Keep components small',
    ]);
  });

  it('drops a section heading when nothing under it stays', () => {
    const { after } = cutRulesFile('# a\n\n## Tips\n- one\n- two\n- three\n');
    expect(after).toBe('# a\n');
  });

  it('keeps a CRLF file all CRLF, with no bare LF lines added', () => {
    const { after, moved } = cutRulesFile(file.split('\n').join('\r\n'));
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    expect(after).toContain('- Never use default exports in lib/\r\n');
    expect(after).toBe(cutRulesFile(file).after.split('\n').join('\r\n'));
    expect(moved.join(' ')).not.toContain('\r');
  });
});

describe('the conflict question', () => {
  it('asks the short job line, and quotes the rules in the options', async () => {
    const snapshot = withFiles(fixtureSnapshot('multi'), fixtureFiles());
    const [conflict] = byKind(await build(snapshot), 'conflict');
    expect(conflict?.question).toBe(
      'Your agents disagree on how to run tests. Which is right?'
    );
    expect(conflict?.options.map((o) => o.detail).join(' ')).toContain(
      '"Run the tests with jest: npm run test"'
    );
  });
});

describe('commandPattern', () => {
  it('keeps the program and its subcommand, not the arguments', () => {
    expect(
      commandPattern(['npm install stripe', 'npm install', 'npm i x'])
    ).toBe('npm install');
    expect(commandPattern(['rm -rf dist'])).toBe('rm');
  });

  it('takes only the part of a run the rule shows as a command', () => {
    const rule = 'Never `git add -A` in this tree';
    expect(
      commandPattern(
        ['cd /tmp/x && git add -A -- src', 'cd ~/app; git add -A .'],
        rule
      )
    ).toBe('git add');
    // "head" here is a plain word, not a command the rule forbids.
    expect(
      commandPattern(
        ['git log | head -5'],
        'Compare against HEAD, never rebase'
      )
    ).toBe('');
    expect(commandPattern(['FOO=1 pkill -f x'], 'Never `pkill -f` here')).toBe(
      'pkill'
    );
  });
});

describe('editLines', () => {
  const item = (text: string, line: number): KnowledgeItem => ({
    id: text,
    text,
    source: { kind: 'claude-md', path: '/x/CLAUDE.md', line },
    repoId: 'x',
    loadedBy: ['claude'],
    heading: null,
    writtenAt: null,
  });

  it('replaces the rule and keeps the bullet', () => {
    expect(
      editLines('# x\n- Node 20 is fine\n', [
        { item: item('Node 20 is fine', 2), replace: 'Node 24 is fine' },
      ])
    ).toBe('# x\n- Node 24 is fine\n');
  });

  it('refuses when the line no longer holds the rule', () => {
    expect(
      editLines('# x\n- something else\n', [
        { item: item('Node 20 is fine', 2), replace: null },
      ])
    ).toBeNull();
  });

  it('keeps CRLF line endings on a replaced rule, one line or wrapped', () => {
    const text =
      '# x\r\n- keep\r\n- use pnpm\r\n  for installs\r\n- Node 20 is fine\r\n';
    expect(
      editLines(text, [
        { item: item('use pnpm for installs', 3), replace: 'use yarn' },
        { item: item('NODE 20 IS FINE', 5), replace: 'Node 24 is fine' },
      ])
    ).toBe('# x\r\n- keep\r\n- use yarn\r\n- Node 24 is fine\r\n');
  });

  it('leaves no stray CR when the last line of a CRLF file with no final newline goes', () => {
    expect(
      editLines('# x\r\n- keep\r\n- drop me', [
        { item: item('drop me', 3), replace: null },
      ])
    ).toBe('# x\r\n- keep');
    expect(
      editLines('# x\n- keep\n- drop me', [
        { item: item('drop me', 3), replace: null },
      ])
    ).toBe('# x\n- keep');
  });
});

describe('the skills card', () => {
  const HOME_SKILLS = '/Users/dev/.claude/skills';
  const WEB = '/Users/dev/code/shop-web';
  const skill = (
    name: string,
    uses30: number | null,
    extra: Partial<SkillUse> = {}
  ): SkillUse => ({
    agent: 'claude',
    name,
    source: 'user',
    path: `${HOME_SKILLS}/${name}/SKILL.md`,
    plugin: null,
    repoId: null,
    tokens: 60,
    uses30,
    ...extra,
  });
  const withSkills = (
    skills: SkillUse[],
    skillListBudget?: number
  ): KnowledgeSnapshot => ({
    ...fixtureSnapshot('multi'),
    skills,
    ...(skillListBudget === undefined ? {} : { skillListBudget }),
  });
  const card = (findings: Finding[]): Finding | undefined =>
    findings.find((f) => f.kind === 'cost' && f.short.includes('not used'));

  it('lists the user and project skills nobody used, with where each override goes', async () => {
    const found = card(
      await build(
        withSkills([
          skill('release-notes', 4),
          skill('alpha-notes', 0),
          skill('gamma-notes', 0, {
            source: 'project',
            repoId: 'shop-web',
            path: `${WEB}/.claude/skills/gamma-notes/SKILL.md`,
          }),
        ])
      )
    );
    expect(found?.question).toBe(
      '2 of your 3 skills went unused in 30 days: alpha-notes and gamma-notes. Turn them off?'
    );
    expect(found?.evidence.map((e) => e.text)).toEqual([
      'alpha-notes',
      'gamma-notes',
    ]);
    expect(found?.evidence.map((e) => e.note)).toEqual([
      'All projects',
      'shop-web',
    ]);
    const off = found?.options.find((o) => o.id === 'off');
    expect(off).toMatchObject({ label: 'Turn off 2 skills', suggested: true });
    expect(off?.changes).toEqual([
      {
        type: 'skill-setting',
        path: '/Users/dev/.claude/settings.json',
        skill: 'alpha-notes',
        value: 'off',
        before: null,
      },
      {
        type: 'skill-setting',
        path: `${WEB}/.claude/settings.local.json`,
        skill: 'gamma-notes',
        value: 'off',
        before: null,
      },
    ]);
    const names = found?.options.find((o) => o.id === 'name-only');
    expect(names?.label).toBe('Keep only their names');
    expect(
      names?.changes.every(
        (c) => c.type === 'skill-setting' && c.value === 'name-only'
      )
    ).toBe(true);
    expect(found?.options.map((o) => o.id)).toEqual([
      'off',
      'name-only',
      'keep',
    ]);
  });

  it('never calls an unmeasured skill unused, and never offers a plugin, built-in or already hidden one', async () => {
    const found = await build(
      withSkills([
        skill('unmeasured', null),
        skill('from-plugin', 0, {
          source: 'plugin',
          plugin: 'suite@market',
          path: '/Users/dev/.claude/plugins/cache/market/suite/skills/from-plugin/SKILL.md',
        }),
        skill('shipped', 0, { source: 'built-in' }),
        skill('already-off', 0, { override: 'off' }),
        skill('already-short', 0, { override: 'name-only' }),
      ])
    );
    expect(card(found)).toBeUndefined();
  });

  it('claims pages only when the budget math gives a saving', async () => {
    const many = (n: number, used: number): SkillUse[] =>
      Array.from({ length: n }, (_, i) =>
        skill(`skill-${i}`, i < used ? 1 : 0, { tokens: 100 })
      );
    // At 1M (10,000 tokens) the list fits, so each one turned off is saved.
    const roomy = card(await build(withSkills(many(60, 10), 10_000)));
    expect(roomy?.why).toBe(
      'Claude Code lists every skill before every message. Turning these 50 off saves about 5 pages there.'
    );
    // At 200k (2,000 tokens) the list is full: the 20 unused already lost
    // their descriptions (10 tokens each, as fitted), and the room they free
    // goes back to the descriptions of the 40 used ones.
    const fitted = Array.from({ length: 60 }, (_, i) =>
      skill(`skill-${i}`, i < 40 ? 1 : 0, { tokens: i < 40 ? 45 : 10 })
    );
    const tight = card(await build(withSkills(fitted, 2_000)));
    expect(tight?.why).toBe(
      'Claude Code has room to describe only some of your skills, so it drops the ones you use least.'
    );
    // Names alone overflow the budget: only what falls below it is saved.
    const crowded = Array.from({ length: 600 }, (_, i) =>
      skill(`skill-${i}`, i < 500 ? 1 : 0, { tokens: 4 })
    );
    expect(card(await build(withSkills(crowded, 2_000)))?.why).toBe(tight?.why);
    // No budget sent: no pages.
    const unknown = card(await build(withSkills(many(60, 10))));
    expect(unknown?.why).toBe(tight?.why);
  });

  it("counts each project's own list, with the built-in skills, not one sum of every project", async () => {
    const API = '/Users/dev/code/shop-api';
    const rows = [
      // Built-in rows are in every project's list.
      skill('shipped', 3, {
        source: 'built-in',
        path: 'built-in:shipped',
        tokens: 2000,
      }),
      // shop-api's own skills, unused: they save in shop-api only.
      ...Array.from({ length: 10 }, (_, i) =>
        skill(`api-${i}`, 0, {
          source: 'project',
          repoId: 'shop-api',
          path: `${API}/.claude/skills/api-${i}/SKILL.md`,
          tokens: 100,
        })
      ),
    ];
    // shop-api's list is 3,000 tokens against a 2,000 budget: turning its 10
    // skills off saves the 1,000 above the budget.
    const found = card(await build(withSkills(rows, 2_000)));
    expect(found?.why).toBe(
      'Claude Code lists every skill before every message. Turning these 10 off saves about a page there.'
    );
  });

  it("stands in for the cost card on Claude's skills folder", async () => {
    const folder = (findings: Finding[]): Finding[] =>
      findings.filter(
        (f) => f.kind === 'cost' && f.evidence[0]?.path === HOME_SKILLS
      );
    const after = await build(withSkills([skill('alpha-notes', 0)]));
    expect(card(after)).toBeDefined();
    expect(folder(after)).toEqual([]);
  });
});

describe('plugin cards', () => {
  const PLUGINS = '/Users/dev/.claude/plugins/cache/official';
  const row = (
    plugin: string,
    name: string,
    repoId: string | null = null
  ): SkillUse => ({
    agent: 'claude',
    name: `${plugin.split('@')[0]}:${name}`,
    source: 'plugin',
    path: `${PLUGINS}/${plugin.split('@')[0]}/skills/${name}/SKILL.md`,
    plugin,
    repoId,
    tokens: 20,
    uses30: 0,
  });
  const source = (
    plugin: string,
    extra: Partial<SkillSourceCost> = {}
  ): SkillSourceCost => ({
    source: 'plugin',
    plugin,
    repoId: null,
    skills: 161,
    uses30: 1,
    tokensPerTurn: 3600,
    turns30: 10_000,
    costPerUse: 36_000_000,
    chats30: 400,
    readTokens: 25_000,
    ...extra,
  });
  const withSources = (
    sources: SkillSourceCost[],
    skills: SkillUse[]
  ): KnowledgeSnapshot => ({
    ...fixtureSnapshot('multi'),
    skills,
    skillSources: sources,
  });
  const cards = (findings: Finding[]): Finding[] =>
    findings.filter((f) => f.kind === 'plugin-unused');

  it('offers to turn off a plugin used once, in the settings file that turns it on', async () => {
    const found = cards(
      await build(
        withSources(
          [source('posthog@official')],
          [row('posthog@official', 'insights')]
        )
      )
    );
    expect(found).toHaveLength(1);
    // Its share of what Claude reads before every message, never a big number.
    expect(found[0]?.question).toBe(
      'The posthog plugin adds about 4 pages to every message, about 1 in 7 of what Claude reads before you type. You used one of its skills once in 30 days.'
    );
    expect(found[0]?.why).toBe(
      "Claude Code lists the plugin's 161 skills before every message, whether or not you use them. Turning the plugin off also turns off what else it adds, such as its commands and tools."
    );
    expect(found[0]?.proof).toBe(
      'Used once in 400 Claude Code chats in the last 30 days.'
    );
    for (const text of [found[0]?.short, found[0]?.question, found[0]?.why]) {
      expect(text).not.toContain(String.fromCharCode(0x2014));
      expect(text).not.toMatch(/\d{1,3}(,\d{3}){2,}/);
      expect(text).not.toMatch(/\btokens?\b/);
    }
    const off = found[0]?.options.find((o) => o.id === 'off');
    expect(off).toMatchObject({
      label: 'Turn off posthog',
      suggested: true,
    });
    expect(off?.changes).toEqual([
      {
        type: 'plugin-setting',
        path: '/Users/dev/.claude/settings.json',
        plugin: 'posthog@official',
        value: false,
        before: true,
      },
    ]);
    expect(found[0]?.options.find((o) => o.id === 'keep')?.changes).toEqual([
      { type: 'none' },
    ]);
  });

  it('puts the costliest first, and leaves small, used or unmeasured plugins alone', async () => {
    const found = cards(
      await build(
        withSources(
          [
            source('small@official', {
              tokensPerTurn: 400,
              uses30: 0,
              costPerUse: null,
            }),
            source('handy@official', { uses30: 40, costPerUse: 900_000 }),
            source('unknown@official', { uses30: null, costPerUse: null }),
            source('seo@official', {
              skills: 26,
              uses30: 0,
              tokensPerTurn: 2400,
              costPerUse: null,
            }),
            source('posthog@official'),
          ],
          ['small', 'handy', 'unknown', 'seo', 'posthog'].map((p) =>
            row(`${p}@official`, 'one')
          )
        )
      )
    );
    expect(found.map((f) => f.evidence[0]?.text)).toEqual([
      'posthog@official',
      'seo@official',
    ]);
    expect(found[1]?.question).toBe(
      'The seo plugin adds about 2 pages to every message, about 1 in 10 of what Claude reads before you type. You did not use any of its skills in 30 days.'
    );
  });

  it("judges use on the person's own chats, not Harbor's automated runs", async () => {
    // 10 uses: rare against the 4,000 sessions on file, but not against the 60
    // chats the person really had (Harbor's temp-folder reviews left out).
    const found = cards(
      await build(
        withSources(
          [source('posthog@official', { uses30: 10, chats30: 60 })],
          [row('posthog@official', 'one')]
        )
      )
    );
    expect(found).toEqual([]);
    // Too few real chats to judge at all.
    expect(
      cards(
        await build(
          withSources(
            [source('posthog@official', { uses30: 0, chats30: 5 })],
            [row('posthog@official', 'one')]
          )
        )
      )
    ).toEqual([]);
  });

  it('says a share in plain words', () => {
    expect(shareSaid(3600, 25_000)).toBe('about 1 in 7');
    expect(shareSaid(500, 1000)).toBe('about half');
    expect(shareSaid(950, 1000)).toBe('almost all');
    expect(shareSaid(30, 1000)).toBe('about 3%');
    expect(shareSaid(1, 1000)).toBe('under 1%');
  });

  it("turns a project-only plugin off in that project's own local settings", async () => {
    const found = cards(
      await build(
        withSources(
          [
            source('kit@official', {
              repoId: 'shop-web',
              uses30: 0,
              costPerUse: null,
            }),
          ],
          [row('kit@official', 'one', 'shop-web')]
        )
      )
    );
    expect(found[0]?.repoId).toBe('shop-web');
    expect(found[0]?.question).toContain('to every message in shop-web');
    expect(found[0]?.options[0]?.changes).toEqual([
      {
        type: 'plugin-setting',
        path: '/Users/dev/code/shop-web/.claude/settings.local.json',
        plugin: 'kit@official',
        value: false,
        before: null,
      },
    ]);
  });

  it('is shown on screen and comes right after broken rules', async () => {
    expect(SHOWN_KINDS).toContain('plugin-unused');
    const { findings } = await buildFindings(
      withSources(
        [source('posthog@official')],
        [row('posthog@official', 'one')]
      ),
      { embed: noVectors, judge: null, usage: new Map() }
    );
    const kinds = findings.map((f) => f.kind).filter((k) => k !== 'broken');
    expect(kinds[0]).toBe('plugin-unused');
  });
});
