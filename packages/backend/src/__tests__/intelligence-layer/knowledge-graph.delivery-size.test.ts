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

/** The value `packages/cli`'s per-file recall arm sends. Not a round number. */
const PROD_CHAR_BUDGET = 700;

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

async function replayCorpus() {
  let rules = 0;
  let chars = 0;
  let overruns = 0;
  for (const c of CORPUS.cases) {
    const r = await service().buildContextForRun({
      principal: systemPrincipal('delivery-size'),
      workspaceId: WS,
      spaceId: null,
      queryHint: c.query,
      charBudget: PROD_CHAR_BUDGET,
    });
    rules += r.atomIds.length;
    chars += r.block.length;
    if (r.block.length > PROD_CHAR_BUDGET) overruns++;
  }
  const n = CORPUS.cases.length;
  return {
    rulesPerDelivery: rules / n,
    budgetUsedPct: (100 * chars) / n / PROD_CHAR_BUDGET,
    overruns,
  };
}

describe('rules delivered per turn at the runtime char budget', () => {
  it('delivers more than 2 rules per turn on average', async () => {
    const { rulesPerDelivery } = await replayCorpus();
    // The bar leaves room for ordinary scoring drift, and fails a budget that
    // reserves a third of itself for a line that never renders.
    expect(rulesPerDelivery).toBeGreaterThan(2.0);
  }, 120_000);

  it('spends most of the budget the operator configured', async () => {
    const { budgetUsedPct } = await replayCorpus();
    // A budget that cannot be spent is not a budget.
    expect(budgetUsedPct).toBeGreaterThan(55);
  }, 120_000);

  it('never exceeds that budget while doing it', async () => {
    // The gain must come from reclaiming dead reservation, never from overrun.
    const { overruns } = await replayCorpus();
    expect(overruns).toBe(0);
  }, 120_000);
});
