/**
 * QA: breaks found by running the real app, as failing tests before the
 * fixes land.
 *
 * 1. A repo with no git remote: its Harbor rules and guardrails answer 409.
 *    With its local key it finds its Space; with no origin it is a plain 409.
 * 2. A share pick with the same text from two files makes two Harbor rules.
 * 3. PATCH /items/:id on a Harbor rule made after the scan answers 404.
 * 4. A file rule moved into Harbor, its write reported after the hour, is lost.
 */
import type { KnowledgeItem, KnowledgeSnapshot } from '@/knowledge/contract';
import { KnowledgeService } from '@/knowledge/knowledge.service';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

const mockFindMany = jest.fn();
const mockCreateRule = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: {
    repoBinding: { findMany: (...a: unknown[]) => mockFindMany(...a) },
  },
}));
jest.mock('@/services/rule-write.service', () => ({
  createRule: (...a: unknown[]) => mockCreateRule(...a),
  retireRule: jest.fn(),
  updateRule: jest.fn(),
}));

// Imported after the mocks, so the port reads the fake database.

import { prismaHarborPort } from '@/knowledge/harbor-port';

const actor = { userId: 'user-1', workspaceId: 'ws-1' };
const LOCAL_KEY =
  'https://local-repo.harbor.invalid/0123456789abcdef0123456789abcdef01234567';

describe('1. a repo with no git remote', () => {
  beforeEach(() => {
    mockFindMany.mockReset();
    mockCreateRule.mockReset();
    mockCreateRule.mockResolvedValue({ id: 'conv-1' });
    // Harbor bound the repo under its local key, as `harbor init` does with no remote.
    mockFindMany.mockResolvedValue([
      { originUrl: LOCAL_KEY, spaceId: 'space-1' },
    ]);
  });

  it('a project rule for a repo the scanner sent with its local key goes into that Space', async () => {
    const repo = {
      id: 'app',
      name: 'app',
      path: '/Users/dev/code/app',
      origin: LOCAL_KEY,
    };
    await expect(
      prismaHarborPort.createRule(actor, 'Use pnpm.', repo)
    ).resolves.toBe('conv-1');
    expect(mockCreateRule).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({
        scope: expect.objectContaining({ spaceIds: ['space-1'] }),
      })
    );
  });

  it('a project rule for a repo the scan sent with no origin is a plain 409 that says what to do, never a guess by name', async () => {
    const repo = {
      id: 'app',
      name: 'app',
      path: '/Users/dev/code/app',
      origin: null,
    };
    // A remote whose path ends in the folder name is not taken as this repo.
    mockFindMany.mockResolvedValue([
      { originUrl: 'https://github.com/someone/app', spaceId: 'space-2' },
    ]);
    await expect(
      prismaHarborPort.createRule(actor, 'Use pnpm.', repo)
    ).rejects.toMatchObject({
      statusCode: 409,
      message: "Harbor can't tell which project app is. Run harbor init in it.",
    });
    expect(mockCreateRule).not.toHaveBeenCalled();
  });
});

describe('2 and 3, in the service', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    process.env.HARBOR_KNOWLEDGE_ALL_KINDS = '1';
    home = scratchHome();
  });

  afterEach(() => {
    delete process.env.HARBOR_KNOWLEDGE_ALL_KINDS;
    home.restore();
  });

  it('2. sending two rules with the same text from two files writes the rule once', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    const base = fixtureSnapshot('multi');
    await service.postSnapshot('user-1', base);
    const share = (await service.findings('user-1', undefined, 'open')).find(
      (f) => f.kind === 'share'
    )!;
    const first = share.evidence[0]!;
    const original = base.items.find(
      (i) => i.source.path === first.path && i.text === first.text
    )!;
    // The same rule written again in another file of the same repo, read by the same agents.
    const copy: KnowledgeItem = {
      ...original,
      id: 'f'.repeat(40),
      source: {
        ...original.source,
        path: original.source.path.replace(/CLAUDE\.md$/, 'docs/CLAUDE.md'),
      },
    };
    const snapshot: KnowledgeSnapshot = {
      ...base,
      items: [...base.items, copy],
    };
    await service.postSnapshot('user-1', snapshot);
    const again = (await service.findings('user-1', undefined, 'open')).find(
      (f) =>
        f.kind === 'share' &&
        f.evidence.filter((e) => e.text === original.text).length === 2
    );
    expect(again).toBeDefined();
    const { changes } = await service.decide('user-1', again!.id, 'pick', [
      original.id,
      copy.id,
    ]);
    // Each file another agent reads gets the line once, and no Harbor copy.
    expect(changes.length).toBeGreaterThan(0);
    for (const change of changes) {
      const added =
        change.type === 'file-edit'
          ? change.after.split('\n').length - change.before.split('\n').length
          : change.type === 'file-create'
            ? change.text.split('\n').filter(Boolean).length
            : 0;
      expect(added).toBe(1);
    }
    expect(harbor.rules.filter((r) => r.text === original.text)).toHaveLength(
      0
    );
  });

  it('3. a Harbor rule made after the scan can be edited', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    await service.postSnapshot('user-1', fixtureSnapshot('multi'));
    // A rule made since the scan, here by hand; the manager or a decision makes them too.
    harbor.rules.push({
      id: 'rule-new',
      text: 'Run the linter before a commit',
      repo: null,
      retired: false,
    });
    const listed = (await service.items('user-1', undefined)).find(
      (i) => i.text === 'Run the linter before a commit'
    );
    expect(listed).toBeDefined();
    await expect(
      service.editItem('user-1', listed!.id, 'Run the linter before a push')
    ).resolves.toMatchObject({ editId: null });
    expect(harbor.rules.find((r) => r.id === 'rule-new')?.text).toBe(
      'Run the linter before a push'
    );
  });

  it('4. a file rule moved into Harbor, its write reported after the hour, is not lost from both places', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    const base = fixtureSnapshot('multi');
    const target = base.items.find(
      (i) => i.source.kind === 'claude-md' && i.source.line !== null
    )!;
    const lines = new Array<string>(target.source.line!).fill('');
    lines[target.source.line! - 1] = `- ${target.text}`;
    await service.postSnapshot('user-1', {
      ...base,
      files: [{ path: target.source.path, text: `${lines.join('\n')}\n` }],
    });
    const moved = await service.moveItem('user-1', target.id, {
      kind: 'harbor',
      repoId: target.repoId,
    });
    expect(moved.editId).not.toBeNull();
    const live = (): string[] =>
      harbor.rules.filter((r) => !r.retired).map((r) => r.text);
    expect(live()).toContain(target.text);

    // The diff sat open past the hour; then the app wrote the file (the line is
    // gone from CLAUDE.md) and reported ok.
    const now = Date.now();
    const later = jest
      .spyOn(Date, 'now')
      .mockReturnValue(now + 2 * 60 * 60 * 1000);
    await service
      .editApplied('user-1', moved.editId!, { ok: true })
      .catch(() => undefined);
    // The watcher scans the changed file; whatever the server answered above,
    // the rule must still be in Harbor, since it is no longer in the file.
    await service.postSnapshot('user-1', {
      ...base,
      items: base.items.filter((i) => i.id !== target.id),
    });
    later.mockRestore();
    expect(live()).toContain(target.text);
  });
});
