/**
 * A Harbor rule is editable from the list even when it was made after the
 * last scan: the edit looks it up in Harbor's live rules, not only in the
 * stored snapshot, and a missing rule is reported without its raw id.
 */
import { KnowledgeService } from '@/knowledge/knowledge.service';

import { fakeHarbor, fixtureSnapshot, scratchHome } from './helpers';

describe('editing a Harbor rule', () => {
  let home: ReturnType<typeof scratchHome>;

  beforeEach(() => {
    home = scratchHome();
  });

  afterEach(() => {
    home.restore();
  });

  it('edits a rule added since the scan, and the list shows the new text', async () => {
    const harbor = fakeHarbor();
    const service = new KnowledgeService(harbor);
    await service.postSnapshot('user-1', fixtureSnapshot('multi'));
    await service.createItem('user-1', {
      text: 'Keep commit messages under 72 characters',
      target: { kind: 'harbor', repoId: null },
    });
    const added = (await service.items('user-1', undefined)).find(
      (i) => i.text === 'Keep commit messages under 72 characters'
    );
    expect(added?.source.kind).toBe('harbor');

    const answer = await service.editItem(
      'user-1',
      added!.id,
      'Keep commit subjects under 72 characters'
    );
    expect(answer.historyId).not.toBeNull();
    expect(harbor.rules.map((r) => r.text)).toContain(
      'Keep commit subjects under 72 characters'
    );
    const texts = (await service.items('user-1', undefined)).map((i) => i.text);
    expect(texts).toContain('Keep commit subjects under 72 characters');
    expect(texts).not.toContain('Keep commit messages under 72 characters');
  });

  it('a rule that is gone gets a 404 that never shows its id', async () => {
    const service = new KnowledgeService(fakeHarbor());
    await service.postSnapshot('user-1', fixtureSnapshot('multi'));
    const id = 'a'.repeat(40);
    const error = await service
      .editItem('user-1', id, 'Anything')
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ statusCode: 404 });
    expect((error as Error).message).not.toContain(id);
  });
});
