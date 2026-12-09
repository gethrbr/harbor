/**
 * A file one repo's CLAUDE.md imports from another repo is listed once, under
 * the repo it is in, and counts in the importing repo's view too.
 */
import { knowledgeSnapshotSchema } from '@/knowledge/contract';
import { inRepo, itemViews } from '@/knowledge/views';

import { fixtureSnapshot } from './helpers';

describe('importedBy', () => {
  const snapshot = fixtureSnapshot('multi');
  const first = snapshot.items.find((item) => item.repoId !== null);
  if (first === undefined) throw new Error('the fixture has an item in a repo');
  const owner = first.repoId ?? 'repo';
  const imported = { ...first, importedBy: ['importer'] };

  it('keeps importedBy through the snapshot schema', () => {
    const parsed = knowledgeSnapshotSchema.parse({
      ...snapshot,
      items: [imported],
    });
    expect(parsed.items[0]?.importedBy).toEqual(['importer']);
  });

  it("is in its own repo's view and the importer's, not a third repo's", () => {
    expect(inRepo(imported, owner)).toBe(true);
    expect(inRepo(imported, 'importer')).toBe(true);
    expect(inRepo(imported, 'elsewhere')).toBe(false);
    const views = itemViews(
      { ...snapshot, items: [imported] },
      {},
      {},
      'importer'
    );
    expect(views.map((view) => view.id)).toEqual([imported.id]);
    expect(views[0]?.importedBy).toEqual(['importer']);
  });
});
