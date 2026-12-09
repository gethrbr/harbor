/**
 * The knowledge store keeps one folder per workspace: a person in one
 * workspace never sees, decides or undoes another's. The single files from
 * before the folders move into the first workspace that reads them.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { KnowledgeService } from '@/knowledge/knowledge.service';
import { knowledgeDir, workspaceDir } from '@/knowledge/store';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

describe('one store per workspace', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    home = scratchHome();
  });

  afterEach(() => {
    home.restore();
  });

  const service = (): KnowledgeService =>
    new KnowledgeService(
      fakeHarbor({
        async workspaceFor(userId: string) {
          return userId === 'user-b' ? 'ws-b' : 'ws-a';
        },
      })
    );

  it('a scan in one workspace is not seen, decided or listed in History from another', async () => {
    const knowledge = service();
    await knowledge.postSnapshot('user-a', fixtureSnapshot('multi'));
    const [finding] = await knowledge.findings('user-a', undefined, 'open');
    expect(finding).toBeDefined();

    expect(await knowledge.findings('user-b', undefined, undefined)).toEqual(
      []
    );
    expect(await knowledge.items('user-b', undefined)).toEqual([]);
    expect((await knowledge.summary('user-b')).findingsOpen).toBe(0);
    await expect(
      knowledge.decide('user-b', finding!.id, finding!.options[0]!.id)
    ).rejects.toMatchObject({ statusCode: expect.any(Number) });

    await knowledge.decide('user-a', finding!.id, finding!.options[0]!.id);
    expect(await knowledge.history('user-b')).toEqual([]);
  });

  it('moves the files from before the folders into the first workspace that reads, and only that one', async () => {
    const knowledge = service();
    // Scan as workspace A, then put its files back where the old store kept them.
    await knowledge.postSnapshot('user-a', fixtureSnapshot('multi'));
    const open = await knowledge.findings('user-a', undefined, 'open');
    const { renameSync, rmSync } = await import('node:fs');
    for (const name of ['snapshot.json', 'state.json']) {
      renameSync(join(workspaceDir('ws-a'), name), join(knowledgeDir(), name));
    }
    rmSync(workspaceDir('ws-a'), { recursive: true });

    expect(await knowledge.findings('user-a', undefined, 'open')).toEqual(open);
    expect(existsSync(join(knowledgeDir(), 'state.json'))).toBe(false);
    expect(await knowledge.findings('user-b', undefined, 'open')).toEqual([]);
  });

  it('a workspace that already has its folder leaves old files alone', async () => {
    mkdirSync(workspaceDir('ws-b'), { recursive: true });
    mkdirSync(knowledgeDir(), { recursive: true });
    writeFileSync(join(knowledgeDir(), 'history.json'), '[]');
    expect(await service().history('user-b')).toEqual([]);
    expect(existsSync(join(knowledgeDir(), 'history.json'))).toBe(true);
  });

  it('no workspace id names a folder outside the store', () => {
    for (const id of ['..', '../x', 'a/b', '%2e%2e']) {
      const dir = workspaceDir(id);
      expect(dir.startsWith(`${knowledgeDir()}/ws-`)).toBe(true);
      expect(dir.slice(knowledgeDir().length + 1)).not.toContain('/');
    }
  });
});
