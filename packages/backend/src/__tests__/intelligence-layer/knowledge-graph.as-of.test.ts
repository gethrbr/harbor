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

import { CONTEXT_DEFAULT_CHAR_BUDGET } from '@/lib/constants/context-budget';
import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type ConventionManifestEntry,
  type FactManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import {
  KnowledgeGraphService,
  appendWiderRecall,
  factAsOf,
  renderAsOfSuffix,
} from '@/services/knowledge-graph.service';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';

const WS = 'ws_as_of';
const RECORDED = '2026-09-28T14:05:00.000Z';
const NOW = '2026-10-12T00:00:00.000Z';

function createFakeStore(seed: Record<string, string>) {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed)) {
    store.set(key, { body, etag: `etag-${store.size}` });
  }
  return {
    async getObjectWithEtag(key: string) {
      const rec = store.get(key);
      if (!rec) return null;
      return { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag };
    },
    async putObjectConditional(params: { key: string; body: string }) {
      store.set(params.key, { body: params.body, etag: 'etag-x' });
      return { etag: 'etag-x' };
    },
    async uploadFile(params: { key: string }) {
      return params.key;
    },
    async deleteFile() {},
    async deleteFiles() {},
    async listObjects() {
      return { objects: [], isTruncated: false };
    },
  };
}

const FACT: FactManifestEntry = {
  schemaVersion: KG_SCHEMA_VERSION,
  type: STORED_FACT_ATOM_TYPE,
  id: 'ka_tmem_logo',
  [STORED_FACT_ID_KEY]: 'logo',
  workspaceId: WS,
  spaceId: '',
  tags: ['logo', 'brand', 'scope:workspace'],
  body: 'The Harbor logo files live at gethrbr.com/media/harbor-logo-1024.png.',
  confidence: 0.85,
  reverted: false,
  edges: [],
  created: RECORDED,
  lastAccessedAt: NOW,
  storeKey: KG_STORE_PATHS.workspaceAtom(WS, 'ka_tmem_logo'),
} as FactManifestEntry;

const RULE: ConventionManifestEntry = {
  schemaVersion: KG_SCHEMA_VERSION,
  type: 'convention',
  id: 'ka_conv_logo',
  conventionId: 'logo',
  workspaceId: WS,
  tags: ['logo', 'brand', 'scope:workspace'],
  body: 'The Harbor logo mark is one colour only, never two-tone.',
  confidence: 0.85,
  reverted: false,
  edges: [],
  created: RECORDED,
  lastAccessedAt: NOW,
  storeKey: KG_STORE_PATHS.workspaceAtom(WS, 'ka_conv_logo'),
};

function makeService(): KnowledgeGraphService {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms: [FACT, RULE] as WorkspaceManifestEntry[],
  };
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  return new KnowledgeGraphService(s3 as never);
}

describe('factAsOf', () => {
  it('is the day a fact fact was recorded', () => {
    expect(factAsOf(FACT)).toBe('2026-09-28');
    expect(renderAsOfSuffix(factAsOf(FACT))).toBe(' — as of 2026-09-28');
  });

  it('dates no rule: a rule is a standing instruction, not a claim about a day', () => {
    expect(factAsOf(RULE)).toBeUndefined();
  });

  it("skips a connector's fact, whose citation already carries its day", () => {
    expect(
      factAsOf({ ...FACT, provenance: { origin: 'connector' } })
    ).toBeUndefined();
  });

  it('renders nothing for a date it cannot read', () => {
    expect(factAsOf({ ...FACT, created: 'not a date' })).toBeUndefined();
    expect(renderAsOfSuffix(undefined)).toBe('');
  });
});

describe('a served fact says when it was true', () => {
  it('puts the day on the fact’s own line, and none on the rule’s', async () => {
    const result = await makeService().buildContextForRun({
      principal: systemPrincipal('kg-unit-test'),
      workspaceId: WS,
      spaceId: null,
      queryHint: 'harbor logo brand files',
      charBudget: CONTEXT_DEFAULT_CHAR_BUDGET,
    });

    const lines = result.block.split('\n');
    const factLine = lines.find((l) => l.includes('harbor-logo-1024.png'));
    const ruleLine = lines.find((l) => l.includes('one colour only'));
    expect(factLine).toMatch(
      /\[mem\].*harbor-logo-1024\.png\. — as of 2026-09-28$/
    );
    expect(ruleLine).toBeDefined();
    expect(ruleLine).not.toContain('as of');
  });

  it('dates a search row, so a widened recall and the search tool carry it too', async () => {
    const outcome = await makeService().searchWorkspace({
      workspaceId: WS,
      query: 'harbor logo brand files',
      principal: systemPrincipal('kg-unit-test'),
    });

    const fact = outcome.results.find((r) => r.id === FACT.id);
    expect(fact?.asOf).toBe('2026-09-28');
    for (const row of outcome.results.filter(
      (r) => r.type !== STORED_FACT_ATOM_TYPE
    )) {
      expect(row).not.toHaveProperty('asOf');
    }
  });

  it('marks a widened fact line the way the scoped line is marked', () => {
    const block = appendWiderRecall(
      '',
      [
        {
          id: FACT.id,
          type: STORED_FACT_ATOM_TYPE,
          tags: [],
          body: FACT.body,
          asOf: '2026-09-28',
        },
      ],
      new Map([[FACT.id, 4]])
    );
    expect(block).toContain(
      '- [#4][mem] The Harbor logo files live at gethrbr.com/media/harbor-logo-1024.png. — as of 2026-09-28'
    );
  });
});
