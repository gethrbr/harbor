jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import * as fs from 'fs';
import * as path from 'path';

import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

/** The slice of the calibration corpus this file reads. Read with `fs` rather
 *  than imported, because the tests tsconfig does not resolve JSON modules. */
interface CalibrationCorpus {
  atoms: Array<{
    id: string;
    type: WorkspaceManifestEntry['type'];
    tags: string[];
    body: string;
    confidence?: number;
  }>;
  cases: Array<{ query: string }>;
}
const CORPUS = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '..', 'fixtures', 'kg-calibration-corpus.json'),
    'utf8'
  )
) as CalibrationCorpus;

const NOW = new Date('2026-08-29T00:00:00.000Z').toISOString();
const WS = 'ws_eval';

const ATOMS: WorkspaceManifestEntry[] = CORPUS.atoms.map(
  (a) =>
    ({
      schemaVersion: KG_SCHEMA_VERSION,
      type: a.type,
      id: a.id,
      conventionId: a.id,
      workspaceId: WS,
      tags: a.tags,
      body: a.body,
      confidence: a.confidence ?? 0.85,
      reverted: false,
      edges: [],
      created: NOW,
      lastAccessedAt: NOW,
      storeKey: KG_STORE_PATHS.workspaceAtom(WS, a.id),
    }) as WorkspaceManifestEntry
);

function service() {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms: ATOMS,
  };
  const key = KG_STORE_PATHS.workspaceManifest(WS);
  const body = JSON.stringify(manifest);
  const s3 = {
    async getObjectWithEtag(k: string) {
      return k === key ? { body: Buffer.from(body, 'utf-8'), etag: 'e' } : null;
    },
    async putObjectConditional() {
      return { etag: 'x' };
    },
    async uploadFile(p: { key: string }) {
      return p.key;
    },
    async deleteFile() {},
    async deleteFiles() {},
    async listObjects() {
      return { objects: [], isTruncated: false };
    },
  };
  return new KnowledgeGraphService(s3 as never);
}

/** Wide enough that the char budget never binds, so only the cap can. */
const WIDE_BUDGET = 20_000;
/** Exploration off the table: both runs of a query must rank identically. */
const rng = (): number => 0.5;

async function run(query: string, maxAtoms?: number, maxRankedAtoms?: number) {
  return service().buildContextForRun({
    principal: systemPrincipal('max-atoms'),
    workspaceId: WS,
    spaceId: null,
    queryHint: query,
    charBudget: WIDE_BUDGET,
    rng,
    ...(maxAtoms === undefined ? {} : { maxAtoms }),
    ...(maxRankedAtoms === undefined ? {} : { maxRankedAtoms }),
  });
}

describe('buildContextForRun maxAtoms', () => {
  it('serves the first N of the uncapped selection, and the block agrees', async () => {
    let bound = 0;
    for (const c of CORPUS.cases) {
      const full = await run(c.query);
      if (full.atomIds.length < 3) continue;
      bound++;

      const capped = await run(c.query, 2);
      expect(capped.atomIds).toEqual(full.atomIds.slice(0, 2));
      expect(capped.atoms?.map((a) => a.id)).toEqual(capped.atomIds);
      expect(capped.selectionScores).toHaveLength(2);
      // The atoms that were cut are not in the text the agent reads.
      for (const cut of full.atoms?.slice(2) ?? []) {
        expect(capped.block).not.toContain(cut.body.slice(0, 40));
      }
      expect(capped.block.length).toBeLessThan(full.block.length);
    }
    // Without this the loop could skip every case and pass on nothing.
    expect(bound).toBeGreaterThan(0);
  }, 120_000);

  it('leaves a selection already under the cap untouched', async () => {
    const c = CORPUS.cases[0];
    const full = await run(c.query);
    const capped = await run(c.query, 24);
    expect(capped.atomIds).toEqual(full.atomIds);
    expect(capped.block).toBe(full.block);
  }, 120_000);
});

/**
 * `maxRankedAtoms`, the CLI hook's cap. With no reader dropping what does not
 * apply, the count is what bounds the junk pushed into every prompt.
 */
describe('buildContextForRun maxRankedAtoms', () => {
  it('stops ranked selection at N, the same N the uncapped run picked first', async () => {
    let bound = 0;
    for (const c of CORPUS.cases) {
      const full = await run(c.query);
      if (full.atomIds.length < 4) continue;
      bound++;

      const capped = await run(c.query, undefined, 3);
      expect(capped.atomIds).toEqual(full.atomIds.slice(0, 3));
      expect(capped.atoms?.map((a) => a.id)).toEqual(capped.atomIds);
    }
    expect(bound).toBeGreaterThan(0);
  }, 120_000);
});

/**
 * `excludeAtomIds`, the session's served set on a mid-session recall.
 * What the agent already holds must not come back,
 * and the slot it would have taken goes to the next atom it has not seen.
 */
describe('buildContextForRun excludeAtomIds', () => {
  async function runExcluding(query: string, excludeAtomIds: string[]) {
    return service().buildContextForRun({
      principal: systemPrincipal('max-atoms'),
      workspaceId: WS,
      spaceId: null,
      queryHint: query,
      charBudget: WIDE_BUDGET,
      rng,
      maxRankedAtoms: 3,
      excludeAtomIds,
    });
  }
  async function runExcludingUncapped(query: string, excludeAtomIds: string[]) {
    return service().buildContextForRun({
      principal: systemPrincipal('max-atoms'),
      workspaceId: WS,
      spaceId: null,
      queryHint: query,
      charBudget: WIDE_BUDGET,
      rng,
      excludeAtomIds,
    });
  }

  it('never serves an excluded atom, and gives its slot to an unseen one', async () => {
    let bound = 0;
    for (const c of CORPUS.cases) {
      const full = await run(c.query);
      if (full.atomIds.length < 4) continue;
      bound++;

      const capped = await run(c.query, undefined, 3);
      const [first, ...rest] = capped.atomIds;
      const next = await runExcluding(c.query, [first]);
      expect(next.atomIds).not.toContain(first);
      const firstBody = full.atoms?.find((a) => a.id === first)?.body ?? '';
      expect(next.block).not.toContain(firstBody.slice(0, 40));
      // The other two stay, and the freed slot is filled. A set, because the
      // block groups by kind, so `atomIds` is not in rank order.
      expect(next.atomIds).toEqual(expect.arrayContaining(rest));
      expect(next.atomIds).toHaveLength(3);
    }
    expect(bound).toBeGreaterThan(0);
  }, 120_000);

  it('serves nothing again when the session already holds the whole answer', async () => {
    let bound = 0;
    for (const c of CORPUS.cases) {
      const full = await run(c.query);
      if (full.atomIds.length === 0) continue;
      bound++;

      const next = await runExcluding(c.query, full.atomIds);
      for (const id of full.atomIds) expect(next.atomIds).not.toContain(id);
    }
    expect(bound).toBeGreaterThan(0);
  }, 120_000);

  it('judges every other atom as if nothing were held', async () => {
    let bound = 0;
    for (const c of CORPUS.cases) {
      const full = await run(c.query);
      for (const held of full.atomIds) {
        bound++;
        const next = await runExcludingUncapped(c.query, [held]);
        expect(next.atomIds).not.toContain(held);
        expect(next.atomIds).toEqual(
          expect.arrayContaining(full.atomIds.filter((id) => id !== held))
        );
      }
    }
    expect(bound).toBeGreaterThan(0);
  }, 240_000);

  it('changes nothing when the list is empty', async () => {
    const c = CORPUS.cases[0];
    const capped = await run(c.query, undefined, 3);
    const same = await runExcluding(c.query, []);
    expect(same.atomIds).toEqual(capped.atomIds);
    expect(same.block).toBe(capped.block);
  }, 120_000);
});
