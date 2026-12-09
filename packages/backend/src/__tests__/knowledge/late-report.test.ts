/**
 * What the app actually wrote always wins. A write not reported within the
 * hour has its Harbor side taken back (the app may never write), but a late
 * ok within the week makes that side again and lands in History. Only an
 * ok:false, or the week passing, makes the takeback final.
 */
import type { KnowledgeItem, KnowledgeSnapshot } from '@/knowledge/contract';
import {
  EDIT_TTL_MS,
  EXPIRED_KEEP_MS,
  KnowledgeService,
} from '@/knowledge/knowledge.service';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

describe('a file rule moved into Harbor, reported late', () => {
  let home: ReturnType<typeof scratchHome>;
  let clock: jest.SpyInstance<number, []> | null = null;

  beforeEach(() => {
    home = scratchHome();
  });

  afterEach(() => {
    clock?.mockRestore();
    clock = null;
    home.restore();
  });

  const at = (ms: number): void => {
    const now = Date.now();
    clock?.mockRestore();
    clock = jest.spyOn(Date, 'now').mockReturnValue(now + ms);
  };

  async function moved(): Promise<{
    service: KnowledgeService;
    harbor: ReturnType<typeof fakeHarbor>;
    base: KnowledgeSnapshot;
    target: KnowledgeItem;
    editId: string;
    live: () => string[];
  }> {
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
    const answer = await service.moveItem('user-1', target.id, {
      kind: 'harbor',
      repoId: target.repoId,
    });
    const live = (): string[] =>
      harbor.rules.filter((r) => !r.retired).map((r) => r.text);
    expect(live()).toContain(target.text);
    return {
      service,
      harbor,
      base,
      target,
      editId: answer.editId!,
      live,
    };
  }

  /** The scan the watcher sends once the app removed the line from the file. */
  const rescan = (
    service: KnowledgeService,
    base: KnowledgeSnapshot,
    target: KnowledgeItem
  ): Promise<unknown> =>
    service.postSnapshot('user-1', {
      ...base,
      items: base.items.filter((i) => i.id !== target.id),
    });

  it('a scan past the hour takes the Harbor side back; a late ok makes it again and records it', async () => {
    const { service, base, target, editId, live } = await moved();
    at(EDIT_TTL_MS + 60_000);
    await rescan(service, base, target);
    expect(live()).not.toContain(target.text);

    const { historyId } = await service.editApplied('user-1', editId, {
      ok: true,
    });
    expect(historyId).not.toBeNull();
    expect(live()).toContain(target.text);
    // A scan after that keeps it.
    await rescan(service, base, target);
    expect(live()).toContain(target.text);
    const [entry] = await service.history('user-1');
    expect(entry?.id).toBe(historyId);
  });

  it('a late ok:false makes the takeback final', async () => {
    const { service, editId, live, target } = await moved();
    at(EDIT_TTL_MS + 60_000);
    await expect(
      service.editApplied('user-1', editId, { ok: false, error: 'denied' })
    ).resolves.toEqual({ historyId: null });
    expect(live()).not.toContain(target.text);
    expect(await service.history('user-1')).toEqual([]);
  });

  it('after the week, a report is refused and the takeback stays', async () => {
    const { service, editId, live, target } = await moved();
    at(EXPIRED_KEEP_MS + 60_000);
    await expect(
      service.editApplied('user-1', editId, { ok: true })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(live()).not.toContain(target.text);
  });
});
