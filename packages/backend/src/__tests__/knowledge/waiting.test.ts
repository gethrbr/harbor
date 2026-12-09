/**
 * A change to a rule waits for the Harbor app to report the last one: a
 * second write to the same rule before then is refused, not stacked.
 */
import { KnowledgeService, LOCK_MS } from '@/knowledge/knowledge.service';

import { fakeHarbor, fixtureSnapshot, scratchHome, withFiles } from './helpers';

describe('a rule with a change waiting for the app', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    home = scratchHome();
  });

  afterEach(() => {
    home.restore();
  });

  async function setUp(): Promise<{
    service: KnowledgeService;
    id: string;
    otherId: string;
  }> {
    const snapshot = fixtureSnapshot('multi');
    const [target, other] = snapshot.items.filter(
      (i) => i.source.kind === 'claude-md' && i.source.line !== null
    );
    const lines: string[] = [];
    for (const item of [target!, other!].filter(
      (i) => i.source.path === target!.source.path
    )) {
      while (lines.length < item.source.line!) lines.push('');
      lines[item.source.line! - 1] = `- ${item.text}`;
    }
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot(
      'user-1',
      withFiles(snapshot, { [target!.source.path]: `${lines.join('\n')}\n` })
    );
    return { service, id: target!.id, otherId: other!.id };
  }

  it('refuses a second edit, a delete and a move of it with 409', async () => {
    const { service, id } = await setUp();
    const first = await service.editItem('user-1', id, 'Edited once');
    expect(first.editId).not.toBeNull();
    const refused = {
      statusCode: 409,
      message: expect.stringContaining(
        'A change to this rule is waiting for the Harbor app'
      ),
    };
    await expect(
      service.editItem('user-1', id, 'Edited twice')
    ).rejects.toMatchObject(refused);
    await expect(service.deleteItem('user-1', id)).rejects.toMatchObject(
      refused
    );
    await expect(
      service.moveItem('user-1', id, { kind: 'harbor', repoId: null })
    ).rejects.toMatchObject(refused);
  });

  it('lets the rule change again once the app reports the write failed', async () => {
    const { service, id } = await setUp();
    const first = await service.editItem('user-1', id, 'Edited once');
    await service.editApplied('user-1', first.editId!, {
      ok: false,
      error: 'disk full',
    });
    const again = await service.editItem('user-1', id, 'Edited twice');
    expect(again.editId).not.toBeNull();
  });

  it('lets the rule change again after the lock lapses, with the first write still waiting', async () => {
    const { service, id } = await setUp();
    const first = await service.editItem('user-1', id, 'Edited once');
    const started = Date.now();
    const clock = jest
      .spyOn(Date, 'now')
      .mockReturnValue(started + LOCK_MS + 1000);
    try {
      const again = await service.editItem('user-1', id, 'Edited twice');
      expect(again.editId).not.toBeNull();
      // The first write is still waiting: a late report of it is heard.
      const waiting = await service.waitingEdits('user-1');
      expect(waiting.edits.map((e) => e.editId)).toEqual([
        first.editId,
        again.editId,
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('lists the waiting writes with their file changes, and forgets one once reported', async () => {
    const { service, id } = await setUp();
    const first = await service.editItem('user-1', id, 'Edited once');
    const listed = await service.waitingEdits('user-1');
    expect(listed.edits).toHaveLength(1);
    expect(listed.edits[0]).toMatchObject({
      editId: first.editId,
      changes: [{ type: 'file-edit' }],
    });
    await service.editApplied('user-1', first.editId!, { ok: true });
    expect((await service.waitingEdits('user-1')).edits).toEqual([]);
  });
});

describe('one Save of a rule written in several places', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    home = scratchHome();
  });

  afterEach(() => {
    home.restore();
  });

  it('is one write for every file, one History entry, and one Undo that puts every file back', async () => {
    const snapshot = fixtureSnapshot('multi');
    const lined = snapshot.items.filter(
      (i) => i.source.kind === 'claude-md' && i.source.line !== null
    );
    // Two files, each holding the same rule.
    const [a, b] = lined;
    const pathB = `${a!.source.path}.copy/CLAUDE.md`;
    const itemB = {
      ...b!,
      id: `${b!.id}-copy`,
      text: a!.text,
      source: { ...b!.source, path: pathB, line: 1 },
    };
    const withCopy = { ...snapshot, items: [...snapshot.items, itemB] };
    const fileA = `${Array.from({ length: a!.source.line! - 1 }, () => '').join('\n')}${a!.source.line! > 1 ? '\n' : ''}- ${a!.text}\n`;
    const fileB = `- ${a!.text}\n`;
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot(
      'user-1',
      withFiles(withCopy, { [a!.source.path]: fileA, [pathB]: fileB })
    );

    const saved = await service.editItem('user-1', a!.id, 'Both say this now', [
      itemB.id,
    ]);
    expect(saved.editId).not.toBeNull();
    expect(
      saved.changes.map((c) => ('path' in c ? c.path : null)).sort()
    ).toEqual([a!.source.path, pathB].sort());
    for (const change of saved.changes) {
      expect(change.type === 'file-edit' && change.after).toContain(
        'Both say this now'
      );
    }

    const { historyId } = await service.editApplied('user-1', saved.editId!, {
      ok: true,
    });
    const history = await service.history('user-1');
    const entry = history.find((h) => h.id === historyId);
    expect(entry).toBeDefined();
    expect(
      history.filter((h) => h.summary.includes('Both say this now'))
    ).toHaveLength(1);
    // Its one Undo writes both files back as they were.
    const undo = entry!.undo.filter((c) => c.type === 'file-edit');
    expect(undo.map((c) => ('path' in c ? c.path : null)).sort()).toEqual(
      [a!.source.path, pathB].sort()
    );
  });

  it('refuses the whole save when one copy cannot be edited, and changes nothing', async () => {
    const snapshot = fixtureSnapshot('multi');
    const [a] = snapshot.items.filter(
      (i) => i.source.kind === 'claude-md' && i.source.line !== null
    );
    // A copy in a file Harbor has no text of: that copy's edit cannot be built.
    const copy = {
      ...a!,
      id: `${a!.id}-nowhere`,
      source: { ...a!.source, path: '/nowhere/CLAUDE.md', line: 1 },
    };
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', {
      ...snapshot,
      items: [...snapshot.items, copy],
    });
    await expect(
      service.editItem('user-1', a!.id, 'New words', [copy.id])
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await service.waitingEdits('user-1')).edits).toEqual([]);
  });
});
