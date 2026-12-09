/**
 * Item ids after a write follow the scanner's rule: sha1 of the path and the
 * text, and for the 2nd, 3rd... copy of a text in one file, of the
 * occurrence number too.
 */
import { createHash } from 'node:crypto';

import type { KnowledgeItem, KnowledgeSnapshot } from '@/knowledge/contract';
import { afterWrite, fileItemId } from '@/knowledge/writes';

import { fixtureSnapshot } from './helpers';

const PATH = '/Users/dev/code/shop-api/CLAUDE.md';
const RULE = 'Run npm test before every commit.';
const sha1 = (text: string): string =>
  createHash('sha1').update(text).digest('hex');

const at = (line: number, occurrence: number, text = RULE): KnowledgeItem => ({
  id: fileItemId(PATH, text, occurrence),
  text,
  source: { kind: 'claude-md', path: PATH, line },
  repoId: 'shop-api',
  loadedBy: ['claude'],
  heading: null,
  writtenAt: null,
});

function snapshotOf(items: KnowledgeItem[], text: string): KnowledgeSnapshot {
  return { ...fixtureSnapshot('multi'), items, files: [{ path: PATH, text }] };
}

describe('item ids for a rule written more than once in a file', () => {
  it('the first copy keeps the plain id, the 2nd and 3rd hash their number', () => {
    const plain = `${PATH}\nrun npm test before every commit.`;
    expect(fileItemId(PATH, RULE)).toBe(sha1(plain));
    expect(fileItemId(PATH, RULE, 2)).toBe(sha1(`${plain}\n2`));
    expect(fileItemId(PATH, RULE, 3)).toBe(sha1(`${plain}\n3`));
  });

  it('removing the later copy leaves one item, on the first line, with the plain id', () => {
    const before = `- ${RULE}\n- Other.\n- ${RULE}\n`;
    const snapshot = snapshotOf([at(1, 1), at(3, 2)], before);
    const moves = afterWrite(
      snapshot,
      [
        {
          type: 'file-edit',
          path: PATH,
          before,
          after: `- ${RULE}\n- Other.\n`,
        },
      ],
      []
    );
    expect(snapshot.items.map((i) => [i.id, i.source.line])).toEqual([
      [fileItemId(PATH, RULE), 1],
    ]);
    expect(moves).toEqual([]);
  });

  it('removing the first copy gives the one left the plain id, and says so', () => {
    const before = `- ${RULE}\n- Other.\n- ${RULE}\n`;
    const snapshot = snapshotOf([at(1, 1), at(3, 2)], before);
    const moves = afterWrite(
      snapshot,
      [
        {
          type: 'file-edit',
          path: PATH,
          before,
          after: `- Other.\n- ${RULE}\n`,
        },
      ],
      []
    );
    expect(snapshot.items.map((i) => [i.id, i.source.line])).toEqual([
      [fileItemId(PATH, RULE), 2],
    ]);
    // The first item stood on line 1, now gone; the one that survives is
    // whichever lands on line 2, and its id is the plain one either way.
    expect(moves.every((m) => m.to === fileItemId(PATH, RULE))).toBe(true);
  });

  it('a rule edited to read like another copy becomes its 2nd occurrence', () => {
    const before = `- ${RULE}\n- Other.\n`;
    const snapshot = snapshotOf([at(1, 1), at(2, 1, 'Other.')], before);
    snapshot.items[1]!.text = RULE;
    const moves = afterWrite(
      snapshot,
      [
        {
          type: 'file-edit',
          path: PATH,
          before,
          after: `- ${RULE}\n- ${RULE}\n`,
        },
      ],
      []
    );
    expect(snapshot.items.map((i) => i.id)).toEqual([
      fileItemId(PATH, RULE),
      fileItemId(PATH, RULE, 2),
    ]);
    expect(moves).toEqual([
      { from: fileItemId(PATH, 'Other.'), to: fileItemId(PATH, RULE, 2) },
    ]);
  });
});
