/**
 * A repo's `connected` (Harbor is on there, from `harbor init` or `bind`) survives the
 * snapshot's parse and reaches the summary; a snapshot from an older CLI has none.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  knowledgeSnapshotSchema,
  knowledgeSummarySchema,
} from '@/knowledge/contract';
import { summaryView } from '@/knowledge/views';

const raw = JSON.parse(
  readFileSync(
    join(
      __dirname,
      '..',
      '..',
      'knowledge',
      '__fixtures__',
      'snapshot.multi.json'
    ),
    'utf8'
  )
) as { repos: Record<string, unknown>[] };

describe('connected projects', () => {
  it('keeps connected per repo through the snapshot and into the summary', () => {
    const marked = {
      ...raw,
      repos: raw.repos.map((repo, i) => ({ ...repo, connected: i === 0 })),
    };
    const snapshot = knowledgeSnapshotSchema.parse(marked);
    expect(snapshot.repos.map((repo) => repo.connected)).toEqual(
      raw.repos.map((_, i) => i === 0)
    );
    const summary = knowledgeSummarySchema.parse(summaryView(snapshot, []));
    expect(summary.repos.map((repo) => repo.connected)).toEqual(
      raw.repos.map((_, i) => i === 0)
    );
  });

  it('leaves connected out when an older CLI sent none', () => {
    const snapshot = knowledgeSnapshotSchema.parse(raw);
    const summary = summaryView(snapshot, []);
    expect(summary.repos.every((repo) => !('connected' in repo))).toBe(true);
  });
});
