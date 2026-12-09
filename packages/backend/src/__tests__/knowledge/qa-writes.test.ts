/**
 * QA round 2: adding, removing and moving rules (`writes.ts` and the
 * service's write path). Where a line lands, which index lines go with a
 * note, bulk limits, and Harbor's side never outliving a write that will
 * not happen.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type Finding,
  itemBulkBodySchema,
  type KnowledgeItem,
  type KnowledgeSnapshot,
} from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';
import { appendUnder, planWrites } from '@/knowledge/writes';

import { fakeHarbor, fixtureSnapshot, scratchHome, withFiles } from './helpers';

const FIXTURES = join(__dirname, '..', '..', 'knowledge', '__fixtures__');

describe('appendUnder: where an added rule lands', () => {
  it('never inside a code block that shows a heading of the same name', () => {
    const text =
      '# Repo\n\n```md\n## Testing\n- example rule\n```\n\n## Testing\n- Use vitest.\n';
    const after = appendUnder(text, 'Testing', '- Run it once.');
    expect(after).toBe(
      '# Repo\n\n```md\n## Testing\n- example rule\n```\n\n## Testing\n- Use vitest.\n- Run it once.\n'
    );
  });

  it('under a top-level "# Testing" heading, instead of adding a second Testing section', () => {
    const text = '# Testing\n- Use vitest.\n';
    expect(appendUnder(text, 'Testing', '- Run it once.')).toBe(
      '# Testing\n- Use vitest.\n- Run it once.\n'
    );
  });

  it('under a heading that ends with closing hashes ("## Testing ##")', () => {
    const text = '## Testing ##\n- Use vitest.\n';
    expect(appendUnder(text, 'Testing', '- Run it once.')).toBe(
      '## Testing ##\n- Use vitest.\n- Run it once.\n'
    );
  });

  it('keeps CRLF line endings in a CRLF file', () => {
    const text = '## Testing\r\n- Use vitest.\r\n';
    expect(appendUnder(text, 'Testing', '- Run it once.')).toBe(
      '## Testing\r\n- Use vitest.\r\n- Run it once.\r\n'
    );
  });

  it('with the section heading twice, adds once (under the first) and adds no third heading', () => {
    const text = '## Testing\n- A.\n\n## Other\n- B.\n\n## Testing\n- C.\n';
    const after = appendUnder(text, 'Testing', '- New.');
    expect(after.match(/^## Testing$/gm)).toHaveLength(2);
    expect(after.match(/- New\./g)).toHaveLength(1);
  });
});

describe('deleting a memory note and its MEMORY.md lines', () => {
  const folder = '/Users/dev/.claude/projects/-Users-dev-code-shop-web/memory';
  const note: KnowledgeItem = {
    id: 'note-a',
    text: 'Flaky checkout test',
    source: { kind: 'claude-memory', path: `${folder}/a.md`, line: 1 },
    repoId: 'shop-web',
    loadedBy: ['claude'],
    heading: null,
    writtenAt: null,
  };
  const index = [
    '# Memory',
    '- [Flaky checkout](a.md) - run it in band',
    '- [Data](data.md) - replaces the old notes in (a.md)',
    '- [Also flaky](./a.md) - the same note, linked with ./',
    '',
  ].join('\n');

  function plan(): { path: string; after?: string; type: string }[] {
    const snapshot: KnowledgeSnapshot = {
      ...fixtureSnapshot('solo'),
      items: [note],
    };
    const files = new Map([
      [`${folder}/a.md`, '# Flaky checkout test\n'],
      [`${folder}/MEMORY.md`, index],
    ]);
    return planWrites(snapshot, files, [
      { kind: 'delete', item: note },
    ]).changes.map((c) => c as { path: string; after?: string; type: string });
  }

  it('keeps an index line of another note that only mentions "(a.md)" in its hook', () => {
    const edit = plan().find((c) => c.type === 'file-edit');
    expect(edit?.after).toContain('- [Data](data.md)');
  });

  it('also removes an index line that links the note as "./a.md"', () => {
    const edit = plan().find((c) => c.type === 'file-edit');
    expect(edit?.after).not.toContain('(./a.md)');
  });
});

describe('bulk limits', () => {
  it('takes 500 ids and refuses 501', () => {
    const ids = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `id-${i}`);
    expect(
      itemBulkBodySchema.safeParse({ ids: ids(500), action: 'delete' }).success
    ).toBe(true);
    expect(
      itemBulkBodySchema.safeParse({ ids: ids(501), action: 'delete' }).success
    ).toBe(false);
  });
});

function lineOf(
  snapshot: KnowledgeSnapshot,
  path: string,
  line: number
): string {
  const text = (snapshot.files ?? []).find((f) => f.path === path)?.text;
  return text?.split('\n')[line - 1] ?? '';
}

describe('the write path in the service', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    process.env.HARBOR_KNOWLEDGE_ALL_KINDS = '1';
    home = scratchHome();
  });

  afterEach(() => {
    delete process.env.HARBOR_KNOWLEDGE_ALL_KINDS;
    jest.restoreAllMocks();
    home.restore();
  });

  /** The full text of every file the fixtures' file edits start from. */
  function fixtureFiles(): Record<string, string> {
    const files: Record<string, string> = {};
    const findings = JSON.parse(
      readFileSync(join(FIXTURES, 'findings.multi.json'), 'utf8')
    ) as Finding[];
    for (const finding of findings)
      for (const option of finding.options)
        for (const change of option.changes)
          if (change.type === 'file-edit') files[change.path] ??= change.before;
    return files;
  }

  it('a bulk delete with a skill in it refuses the whole request and retires no Harbor rule', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    await service.postSnapshot('user-1', fixtureSnapshot('multi'));
    const items = await service.items('user-1', undefined);
    const rule = items.find((i) => i.source.kind === 'harbor')!;
    const skill = items.find((i) => i.source.kind === 'skill')!;
    await expect(
      service.bulkItems('user-1', {
        ids: [rule.id, skill.id],
        action: 'delete',
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(harbor.live.map((r) => r.id)).toContain(
      rule.source.path.slice('harbor:'.length)
    );
    expect(harbor.retiredLive).toEqual([]);
  });

  it('a decision waiting for the app is taken back, not dropped, when a new scan no longer has its finding', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    const snapshot = withFiles(fixtureSnapshot('multi'), fixtureFiles());
    await service.postSnapshot('user-1', snapshot);
    const findings = await service.findings('user-1', undefined, 'open');
    const mixed = findings
      .flatMap((f) => f.options.map((o) => ({ f, o })))
      .find(
        ({ o }) =>
          o.changes.some((c) => c.type === 'file-edit') &&
          o.changes.some((c) => c.type === 'harbor-rule')
      );
    expect(mixed).toBeDefined();
    const response = await service.decide('user-1', mixed!.f.id, mixed!.o.id);
    expect(response.changes.length).toBeGreaterThan(0);
    const made = harbor.rules.filter((r) => !r.retired).length;
    expect(made).toBeGreaterThan(0);

    // The app found the file changed and Harbor scanned again; this finding is gone.
    await service.postSnapshot('user-1', {
      ...snapshot,
      items: [],
      files: [],
      broken: [],
      stale: [],
      context: [],
    });
    const stillThere = (
      await service.findings('user-1', undefined, undefined)
    ).some((f) => f.id === mixed!.f.id);
    expect(stillThere).toBe(false);
    expect(harbor.rules.filter((r) => !r.retired)).toHaveLength(0);
  });

  it('moving one file rule to Harbor twice before the app writes makes one Harbor rule, not two', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    const snapshot = withFiles(fixtureSnapshot('multi'), fixtureFiles());
    await service.postSnapshot('user-1', snapshot);
    const items = await service.items('user-1', undefined);
    const fileRule = items.find(
      (i) =>
        i.source.kind !== 'harbor' &&
        i.source.line !== null &&
        (snapshot.files ?? []).some((f) => f.path === i.source.path) &&
        lineOf(snapshot, i.source.path, i.source.line).includes(i.text)
    )!;
    expect(fileRule).toBeDefined();
    const to = { kind: 'harbor' as const, repoId: fileRule.repoId };
    await service.moveItem('user-1', fileRule.id, to);
    await service.moveItem('user-1', fileRule.id, to).catch(() => undefined);
    expect(
      harbor.rules.filter((r) => !r.retired && r.text === fileRule.text)
    ).toHaveLength(1);
  });

  it('a file write left unreported for over an hour is taken back at the next scan', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    const snapshot = withFiles(fixtureSnapshot('multi'), fixtureFiles());
    await service.postSnapshot('user-1', snapshot);
    const items = await service.items('user-1', undefined);
    const target = (snapshot.files ?? []).find((f) =>
      items.some((i) => i.source.path === f.path && i.source.kind !== 'harbor')
    )!;
    const rule = items.find((i) => i.source.kind === 'harbor')!;
    const moved = await service.moveItem('user-1', rule.id, {
      kind: 'file',
      path: target.path,
    });
    expect(moved.editId).not.toBeNull();
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 2 * 60 * 60 * 1000);
    await service.postSnapshot('user-1', snapshot);
    const after = await service.items('user-1', undefined);
    expect(after.some((i) => i.id === rule.id)).toBe(true);
  });

  it('undo of a move from Harbor into a file: a failed restore answers 502 and a retry finishes it', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    const snapshot = withFiles(fixtureSnapshot('multi'), fixtureFiles());
    await service.postSnapshot('user-1', snapshot);
    const items = await service.items('user-1', undefined);
    const target = (snapshot.files ?? []).find((f) =>
      items.some((i) => i.source.path === f.path && i.source.kind !== 'harbor')
    )!;
    const rule = items.find((i) => i.source.kind === 'harbor')!;
    const ruleId = rule.source.path.slice('harbor:'.length);
    const moved = await service.moveItem('user-1', rule.id, {
      kind: 'file',
      path: target.path,
    });
    const { historyId } = await service.editApplied('user-1', moved.editId!, {
      ok: true,
    });
    expect(harbor.retiredLive.map((r) => r.id)).toContain(ruleId);

    const restore = harbor.restoreRule.bind(harbor);
    let failOnce = true;
    harbor.restoreRule = async (actor, id) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('database away');
      }
      return restore(actor, id);
    };
    await expect(service.undo('user-1', historyId!)).rejects.toMatchObject({
      statusCode: 502,
    });
    expect(harbor.live.map((r) => r.id)).not.toContain(ruleId);
    const entry = (await service.history('user-1')).find(
      (h) => h.id === historyId
    )!;
    expect(entry.undoneAt).toBeNull();

    const second = await service.undo('user-1', historyId!);
    expect(harbor.live.map((r) => r.id)).toContain(ruleId);
    expect(second.changes).toEqual([
      expect.objectContaining({ type: 'file-edit', path: target.path }),
    ]);
    await expect(service.undo('user-1', historyId!)).rejects.toMatchObject({
      statusCode: 409,
    });
  });
});
