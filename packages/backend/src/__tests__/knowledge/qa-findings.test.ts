/**
 * Adversarial checks of the knowledge findings and service (QA): opposite
 * rules never called copies, copies stay inside one project, line edits work
 * on rules that wrap, concurrent decisions, and the summary agreeing with
 * what the screens list.
 */
import { buildFindings } from '@/knowledge/build';
import {
  FINDING_KINDS,
  type Finding,
  type KnowledgeItem,
  type KnowledgeSnapshot,
} from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import type { Embed } from '@/knowledge/similarity';
import { editLines } from '@/knowledge/text';

import { fakeHarbor, fixtureSnapshot, scratchHome, withFiles } from './helpers';

const CLAUDE_MD = '/Users/dev/code/shop-web/CLAUDE.md';
const AGENTS_MD = '/Users/dev/code/shop-web/AGENTS.md';

const item = (
  id: string,
  text: string,
  path: string,
  repoId: string | null = 'shop-web',
  line = 1
): KnowledgeItem => ({
  id,
  text,
  source: {
    kind: path.endsWith('AGENTS.md') ? 'agents-md' : 'claude-md',
    path,
    line,
  },
  repoId,
  loadedBy: ['claude'],
  heading: null,
  writtenAt: null,
});

/** A model that calls every text the same thing: the worst case for telling copies from opposites. */
const allAlike: Embed = async (texts) =>
  texts.map(() => {
    const v = new Array<number>(64).fill(0);
    v[0] = 1;
    return v;
  });

async function doubles(
  items: KnowledgeItem[],
  embed: Embed = allAlike
): Promise<Finding[]> {
  const snapshot: KnowledgeSnapshot = { ...fixtureSnapshot('solo'), items };
  const { findings } = await buildFindings(snapshot, {
    embed,
    judge: null,
    usage: new Map(),
    kinds: FINDING_KINDS,
  });
  return findings.filter((f) => f.kind === 'double');
}

/** Each double's rule texts, as sets. */
const groupsOf = (found: Finding[]): string[][] =>
  found.map((f) => f.evidence.map((e) => e.text).sort());

describe('opposite rules are never copies', () => {
  it.each([
    ['Indent with tabs', 'Never use tabs for indentation'],
    ['Use tabs', "Don't use tabs"],
    [
      'Always run the linter before a commit',
      'Do not run the linter before a commit',
    ],
    ['Commit straight to main', 'Never commit straight to main'],
  ])('"%s" vs "%s"', async (a, b) => {
    const found = await doubles([
      item('a', a, CLAUDE_MD),
      item('b', b, AGENTS_MD),
    ]);
    expect(groupsOf(found)).toEqual([]);
  });

  it('does not join two opposites into one copy group through a third rule like both', async () => {
    const yes = 'Indent with tabs';
    const middle = 'Indentation: tabs or spaces, match the file';
    const no = 'Never indent with tabs';
    const found = await doubles([
      item('yes', yes, CLAUDE_MD, 'shop-web', 1),
      item('middle', middle, CLAUDE_MD, 'shop-web', 2),
      item('no', no, AGENTS_MD, 'shop-web', 1),
    ]);
    for (const group of groupsOf(found)) {
      expect(group.includes(yes) && group.includes(no)).toBe(false);
    }
  });
});

describe('copies stay inside one project', () => {
  it('the same rule in two different repos is not a copy', async () => {
    const rule = 'Use pnpm for every install';
    const found = await doubles([
      item('a', rule, '/Users/dev/code/shop-web/CLAUDE.md', 'shop-web'),
      item('b', rule, '/Users/dev/code/shop-api/CLAUDE.md', 'shop-api'),
    ]);
    expect(found).toEqual([]);
  });

  it('the same words in other casing and spacing in one repo is a copy, even with no model', async () => {
    const found = await doubles(
      [
        item('a', 'Use pnpm for every install', CLAUDE_MD),
        item('b', 'use  PNPM for every install.', AGENTS_MD),
      ],
      async () => null
    );
    expect(found).toHaveLength(1);
  });
});

describe('line edits on rules that wrap', () => {
  const text =
    '# Rules\n- Use pnpm for every install,\n  never npm or yarn.\n- Tabs.\n';
  const wrapped = item(
    'w',
    'Use pnpm for every install, never npm or yarn.',
    CLAUDE_MD,
    'shop-web',
    2
  );

  it('can remove a bullet that wraps onto a second line, and removes both lines', () => {
    expect(editLines(text, [{ item: wrapped, replace: null }])).toBe(
      '# Rules\n- Tabs.\n'
    );
  });

  it('can rewrite a bullet that wraps onto a second line', () => {
    const after = editLines(text, [{ item: wrapped, replace: 'Use pnpm.' }]);
    expect(after).toBe('# Rules\n- Use pnpm.\n- Tabs.\n');
  });
});

describe('the service under adversarial use', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    process.env.HARBOR_KNOWLEDGE_ALL_KINDS = '1';
    home = scratchHome();
  });

  afterEach(() => {
    delete process.env.HARBOR_KNOWLEDGE_ALL_KINDS;
    home.restore();
  });

  it('two concurrent decisions on one finding: one wins, the other is refused, and Harbor writes once', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    await service.postSnapshot('user-1', fixtureSnapshot('multi'));
    const findings = await service.findings('user-1', undefined, 'open');
    const guard = findings.find((f) =>
      f.options.some(
        (o) =>
          o.changes.length > 0 && o.changes.every((c) => c.type === 'guardrail')
      )
    );
    expect(guard).toBeDefined();
    const option = guard!.options.find(
      (o) =>
        o.changes.length > 0 && o.changes.every((c) => c.type === 'guardrail')
    )!;
    const results = await Promise.allSettled([
      service.decide('user-1', guard!.id, option.id),
      service.decide('user-1', guard!.id, option.id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(harbor.guardrails.filter((g) => !g.removed)).toHaveLength(1);
    expect(
      (await service.history('user-1')).filter((h) => h.findingId === guard!.id)
    ).toHaveLength(1);
  });

  it('the summary counts equal what the list screens show', async () => {
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', fixtureSnapshot('multi'));
    const summary = await service.summary('user-1');
    const items = await service.items('user-1', undefined);
    const open = await service.findings('user-1', undefined, 'open');
    expect(summary.items).toBe(items.length);
    expect(summary.findingsOpen).toBe(open.length);
  });

  it('after a rule edit is applied, the stored item id still follows the contract (sha1 of path and new text)', async () => {
    const snapshot = withFiles(fixtureSnapshot('multi'), {});
    const target = snapshot.items.find(
      (i) => i.source.kind === 'claude-md' && i.source.line !== null
    )!;
    const lines = new Array<string>(target.source.line!).fill('');
    lines[target.source.line! - 1] = `- ${target.text}`;
    const fileText = `${lines.join('\n')}\n`;
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot(
      'user-1',
      withFiles(snapshot, { [target.source.path]: fileText })
    );
    const edit = await service.editItem(
      'user-1',
      target.id,
      'A brand new rule text'
    );
    await service.editApplied('user-1', edit.editId!, { ok: true });
    const items = await service.items('user-1', undefined);
    const edited = items.find((i) => i.text === 'A brand new rule text');
    expect(edited).toBeDefined();
    const { createHash } = await import('node:crypto');
    const expected = createHash('sha1')
      .update(`${target.source.path}\na brand new rule text`)
      .digest('hex');
    expect(edited!.id).toBe(expected);
  });

  it('undo of a file rule edit also puts the stored file text back, so the next edit is not built on text no longer on disk', async () => {
    const snapshot = fixtureSnapshot('multi');
    const target = snapshot.items.find(
      (i) => i.source.kind === 'claude-md' && i.source.line !== null
    )!;
    const lines = new Array<string>(target.source.line!).fill('');
    lines[target.source.line! - 1] = `- ${target.text}`;
    const original = `${lines.join('\n')}\n`;
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot(
      'user-1',
      withFiles(snapshot, { [target.source.path]: original })
    );
    const edit = await service.editItem('user-1', target.id, 'Edited once');
    const { historyId } = await service.editApplied('user-1', edit.editId!, {
      ok: true,
    });
    await service.undo('user-1', historyId!);
    // On disk the file is `original` again (the app applied the undo). Edit again:
    const items = await service.items('user-1', undefined);
    const again = items.find(
      (i) =>
        i.source.path === target.source.path &&
        i.source.line === target.source.line
    )!;
    const second = await service
      .editItem('user-1', again.id, 'Edited twice')
      .catch((e: Error) => e);
    expect(second).not.toBeInstanceOf(Error);
    const change = (second as { changes: { type: string; before?: string }[] })
      .changes[0]!;
    expect(change.before).toBe(original);
  });
});
