/**
 * The shared fixtures parse against the contract, and tell one story.
 *
 * The CLI and frontend mirrors parse the same files in their own contract
 * tests, so a change to the contract that skips the fixtures fails here first.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type Change,
  findingListSchema,
  knowledgeSnapshotSchema,
  knowledgeSummarySchema,
  knowledgeViewsSchema,
} from '@/knowledge/contract';

const DIR = join(__dirname, '..', '..', 'knowledge', '__fixtures__');
const read = (name: string): unknown =>
  JSON.parse(readFileSync(join(DIR, name), 'utf8')) as unknown;

describe.each(['multi', 'solo'] as const)('knowledge fixtures (%s)', (mode) => {
  const snapshot = knowledgeSnapshotSchema.parse(read(`snapshot.${mode}.json`));
  const findings = findingListSchema.parse(read(`findings.${mode}.json`));
  const views = knowledgeViewsSchema.parse(read(`views.${mode}.json`));
  const itemIds = new Set(snapshot.items.map((i) => i.id));
  const findingIds = new Set(findings.map((f) => f.id));

  it('sums up the snapshot and the findings', () => {
    const summary = knowledgeSummarySchema.parse(read(`summary.${mode}.json`));
    expect(summary.agents).toEqual(snapshot.agents);
    expect(summary.items).toBe(snapshot.items.length);
    // The summary counts the rules the Knowledge view lists, Harbor's own included.
    expect(summary.items).toBe(views.items.length);
    expect(new Set(views.items.map((i) => i.id))).toEqual(itemIds);
    expect(summary.findingsOpen).toBe(
      findings.filter((f) => f.status === 'open').length
    );
  });

  it('carries the full text of the files it edits, and each repo origin', () => {
    const texts = new Map((snapshot.files ?? []).map((f) => [f.path, f.text]));
    expect(texts.size).toBeGreaterThan(0);
    for (const repo of snapshot.repos) expect(repo.origin).toMatch(/^https:/);
    for (const finding of findings) {
      for (const option of finding.options) {
        for (const change of option.changes) {
          if (change.type === 'file-edit') {
            expect(texts.get(change.path)).toBe(change.before);
          }
        }
      }
    }
  });

  it('has the agents of its mode', () => {
    expect(snapshot.agents).toHaveLength(mode === 'multi' ? 4 : 1);
  });

  it('loads items only into agents found on the Mac', () => {
    for (const item of snapshot.items) {
      for (const agent of item.loadedBy) {
        expect(snapshot.agents).toContain(agent);
      }
    }
  });

  it('has unique item and finding ids', () => {
    expect(itemIds.size).toBe(snapshot.items.length);
    expect(findingIds.size).toBe(findings.length);
  });

  it('points broken runs and stale entries at real items', () => {
    for (const run of snapshot.broken) expect(itemIds).toContain(run.itemId);
    for (const entry of snapshot.stale) expect(itemIds).toContain(entry.itemId);
  });

  it('keeps every scanned item in the items view', () => {
    const viewIds = new Set(views.items.map((i) => i.id));
    for (const id of itemIds) expect(viewIds).toContain(id);
  });

  it('suggests exactly one option per finding', () => {
    for (const finding of findings) {
      expect(finding.options.filter((o) => o.suggested)).toHaveLength(1);
    }
  });

  it('edits files with their full text, and only files on the made-up Mac', () => {
    const changes: Change[] = findings.flatMap((f) =>
      f.options.flatMap((o) => o.changes)
    );
    for (const change of changes) {
      if (change.type !== 'file-edit' && change.type !== 'file-delete') {
        continue;
      }
      expect(change.path.startsWith('/Users/dev/')).toBe(true);
      if (change.type === 'file-edit') {
        expect(change.before).not.toBe(change.after);
        expect(change.before.endsWith('\n')).toBe(true);
      }
    }
  });

  it('links cost rows, the map and history to real findings', () => {
    for (const cost of views.cost) {
      for (const part of cost.parts) {
        if (part.findingId) expect(findingIds).toContain(part.findingId);
      }
    }
    for (const d of views.map.disagreements) {
      expect(findingIds).toContain(d.findingId);
    }
  });

  it('has no em dashes in any copy', () => {
    for (const name of ['snapshot', 'findings', 'views']) {
      const raw = readFileSync(join(DIR, `${name}.${mode}.json`), 'utf8');
      // U+2014, written as an escape so this file has none either.
      expect(raw).not.toContain('—');
    }
  });
});
