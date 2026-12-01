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

jest.mock('@harbor/ai');

// The reader stage's two lookups. Neither decides anything here, and stubbing
// them keeps this suite off the database.
jest.mock('@/lib/utils/usage-actor', () => ({
  ...jest.requireActual('@/lib/utils/usage-actor'),
  resolveWorkspaceUsageActor: jest.fn(async () => null),
}));
jest.mock('@/lib/kg/workspace-people', () => ({
  ...jest.requireActual('@/lib/kg/workspace-people'),
  workspacePii: jest.fn(async () => ({ posture: 'mask', context: {} })),
}));

import { generateStructuredObject } from '@harbor/ai';
import { CONTEXT_DEFAULT_CHAR_BUDGET } from '@/lib/constants/context-budget';
import { systemPrincipal } from '@/lib/kg/atom-acl';
import { HOOK_UNRANKED_HELP_KINDS, type HelpKind } from '@/lib/kg/help-kind';
import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type ConventionManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import {
  groupObservations,
  type ObservationRow,
} from '../fixtures/citation-observation-groupby';
import logger from '@/lib/utils/logger';
import {
  MIN_CORPUS_OBSERVATIONS,
  resetAtomSuppressionCache,
} from '@/services/citation-prior.service';
import {
  KnowledgeGraphService,
  SUPPRESSED_KEEP_AT,
  SUPPRESSED_READ_TOP,
  type RerankMode,
} from '@/services/knowledge-graph.service';

const gen = generateStructuredObject as jest.MockedFunction<
  typeof generateStructuredObject
>;

const NOW = new Date('2026-10-26T00:00:00.000Z').toISOString();
const WS = 'ws_suppress_reader';
const QUERY = 'prisma migration schema database conventions';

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

function makeConvention(
  id: string,
  body: string,
  tags: string[]
): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id.replace('ka_conv_', ''),
    workspaceId: WS,
    tags,
    body,
    confidence: 0.85,
    reverted: false,
    edges: [],
    created: NOW,
    lastAccessedAt: NOW,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  };
}

/** The suppressed atom, worded to rank first for `QUERY`. */
const RULE = 'ka_conv_reset';
const RULE_BODY =
  'Prisma migration schema database convention: never run prisma migrate reset on the development database, it wipes every row.';

const ALL_QUERY_TAGS = [
  'prisma',
  'migration',
  'schema',
  'database',
  'conventions',
  'scope:workspace',
];

const rule = (tags: string[] = ALL_QUERY_TAGS): ConventionManifestEntry =>
  makeConvention(RULE, RULE_BODY, tags);

/** Other rules on the same subject that rank under `RULE`. */
const other = (n: number): ConventionManifestEntry =>
  makeConvention(
    `ka_conv_other_${n}`,
    `Rule ${n}: name each prisma migration for the schema change it makes.`,
    ['prisma', 'migration', 'schema', 'scope:workspace']
  );

/** Rules that match every query word, so `RULE` can be pushed past the top 3. */
const strong = (n: number): ConventionManifestEntry =>
  makeConvention(
    `ka_conv_strong_${n}`,
    `Strong match ${n}: every prisma migration schema change on the database follows the conventions doc.`,
    ALL_QUERY_TAGS
  );

/** A workspace citing at ~50%, and `RULE` served ten times and cited never. */
function observationRows(): Array<{
  atomId: string;
  cited: boolean;
  alwaysOn: boolean;
}> {
  const rows = [];
  for (let i = 0; i < MIN_CORPUS_OBSERVATIONS; i++) {
    rows.push({
      atomId: `elsewhere_${i % 20}`,
      cited: i % 2 === 0,
      alwaysOn: false,
    });
  }
  for (let i = 0; i < 10; i++) {
    rows.push({ atomId: RULE, cited: false, alwaysOn: false });
  }
  return rows;
}

function observationClient(rows: ObservationRow[]) {
  return {
    citationObservation: {
      groupBy: jest
        .fn()
        .mockImplementation((args: { where: { alwaysOn?: boolean } }) =>
          Promise.resolve(groupObservations(rows, args.where))
        ),
    },
  };
}

function makeService(
  atoms: ConventionManifestEntry[],
  rows: ObservationRow[]
): KnowledgeGraphService {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW,
    atoms: atoms as WorkspaceManifestEntry[],
  };
  const s3 = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  const service = new KnowledgeGraphService(s3 as never);
  (service as unknown as { prisma: unknown }).prisma = observationClient(rows);
  return service;
}

const build = (
  service: KnowledgeGraphService,
  rerankMode?: RerankMode,
  unrankedHelpKinds?: ReadonlySet<HelpKind>
) =>
  service.buildContextForRun({
    principal: systemPrincipal('kg-unit-test'),
    workspaceId: WS,
    spaceId: null,
    queryHint: QUERY,
    charBudget: CONTEXT_DEFAULT_CHAR_BUDGET,
    ...(rerankMode ? { rerankMode } : {}),
    ...(unrankedHelpKinds ? { unrankedHelpKinds } : {}),
  });

/** The reader scores `RULE` at `ruleScore` and every other fact at 8. */
function readerScores(ruleScore: number): void {
  gen.mockImplementation(async (args: unknown) => {
    const prompt = (args as { prompt: string }).prompt;
    const lines = prompt.split('FACTS TO SCORE:')[1].trim().split('\n');
    return {
      data: Object.fromEntries(
        lines.map((line, i) => [
          `f${i + 1}`,
          line.includes('migrate reset') ? ruleScore : 8,
        ])
      ),
    } as never;
  });
}

/** Every fact line the reader was sent, across all calls. */
const readerLines = (): string[] =>
  gen.mock.calls.flatMap(([args]) =>
    (args as { prompt: string }).prompt
      .split('FACTS TO SCORE:')[1]
      .trim()
      .split('\n')
  );

describe('a suppressed atom among the best few goes to the reader', () => {
  const saved = {
    suppression: process.env.KG_ATOM_SUPPRESSION,
    bar: process.env.KG_RERANK_ABSTAIN_BELOW,
  };

  beforeEach(() => {
    resetAtomSuppressionCache();
    jest.clearAllMocks();
    gen.mockReset();
    delete process.env.KG_ATOM_SUPPRESSION;
    // Prod's abstention bar, so the tests show the keep bar is a separate one.
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
  });
  afterAll(() => {
    for (const [key, value] of [
      ['KG_ATOM_SUPPRESSION', saved.suppression],
      ['KG_RERANK_ABSTAIN_BELOW', saved.bar],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('keeps the bar where the rubric says "clearly applicable"', () => {
    expect(SUPPRESSED_READ_TOP).toBe(3);
    expect(SUPPRESSED_KEEP_AT).toBe(7);
  });

  it('is a fair test: with no record the rule is served and is the top hit', async () => {
    readerScores(9);
    const result = await build(
      makeService([other(1), other(2), rule()], []),
      'live'
    );
    expect(result.atomIds[0]).toBe(RULE);
  });

  // MUTATION: drop every suppressed atom before the reader again and it goes red.
  it('serves a suppressed top hit the reader scores at the keep bar or more', async () => {
    readerScores(SUPPRESSED_KEEP_AT);
    const atoms = [rule(), other(1), other(2)];

    const result = await build(makeService(atoms, observationRows()), 'live');

    expect(readerLines().some((l) => l.includes('migrate reset'))).toBe(true);
    expect(result.atomIds).toContain(RULE);
    expect(logger.info).toHaveBeenCalledWith(
      '[kg] usage-earned suppression, the reader on its top hits',
      expect.objectContaining({
        asked: 1,
        kept: [{ id: RULE, score: SUPPRESSED_KEEP_AT }],
        verdict: 'live',
      })
    );
  });

  // MUTATION: compare against the abstention bar (2) instead of the keep bar and it goes red.
  it('drops it when the reader scores it under the keep bar, though above abstention', async () => {
    readerScores(SUPPRESSED_KEEP_AT - 1);
    const atoms = [rule(), other(1), other(2)];

    const result = await build(makeService(atoms, observationRows()), 'live');

    expect(readerLines().some((l) => l.includes('migrate reset'))).toBe(true);
    expect(result.atomIds).not.toContain(RULE);
    expect(result.atomIds).toEqual(
      expect.arrayContaining(['ka_conv_other_1', 'ka_conv_other_2'])
    );
  });

  it('drops it unread when the reader is off', async () => {
    readerScores(10);
    const atoms = [rule(), other(1)];

    const result = await build(makeService(atoms, observationRows()));

    expect(gen).not.toHaveBeenCalled();
    expect(result.atomIds).not.toContain(RULE);
  });

  it('drops it when the reader runs in shadow, which may not change what ships', async () => {
    readerScores(10);
    const atoms = [rule(), other(1)];

    const result = await build(makeService(atoms, observationRows()), 'shadow');

    expect(result.atomIds).not.toContain(RULE);
  });

  // MUTATION: keep a probation atom when `liveVerdict` is null and it goes red.
  it('drops it when the reader fails, since nothing vouched for it', async () => {
    gen.mockRejectedValue(new Error('429'));
    const atoms = [rule(), other(1)];

    const result = await build(makeService(atoms, observationRows()), 'live');

    expect(result.atomIds).not.toContain(RULE);
    expect(result.atomIds).toContain('ka_conv_other_1');
  });

  // MUTATION: raise SUPPRESSED_READ_TOP to the whole list and it goes red.
  it('never sends the reader a suppressed atom ranked under the top 3', async () => {
    readerScores(10);
    const atoms = [
      strong(1),
      strong(2),
      strong(3),
      rule(['database', 'scope:workspace']),
    ];

    // Fair: with no record the reader does read it, so it is a candidate.
    await build(makeService(atoms, []), 'live');
    expect(readerLines().some((l) => l.includes('migrate reset'))).toBe(true);

    resetAtomSuppressionCache();
    gen.mockClear();
    const result = await build(makeService(atoms, observationRows()), 'live');

    expect(readerLines().some((l) => l.includes('migrate reset'))).toBe(false);
    expect(result.atomIds).not.toContain(RULE);
  });
});

describe('a held kind among the best few goes to the reader', () => {
  const held = (tags?: string[]): ConventionManifestEntry => ({
    ...rule(tags),
    helpKind: 'style',
  });
  const saved = process.env.KG_RERANK_ABSTAIN_BELOW;

  beforeEach(() => {
    resetAtomSuppressionCache();
    jest.clearAllMocks();
    gen.mockReset();
    process.env.KG_RERANK_ABSTAIN_BELOW = '2';
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.KG_RERANK_ABSTAIN_BELOW;
    else process.env.KG_RERANK_ABSTAIN_BELOW = saved;
  });

  // MUTATION: drop every held atom before the reader again and it goes red.
  it('serves a held top hit the reader scores at the keep bar or more', async () => {
    readerScores(SUPPRESSED_KEEP_AT);

    const result = await build(
      makeService([held(), other(1), other(2)], []),
      'live',
      HOOK_UNRANKED_HELP_KINDS
    );

    expect(result.atomIds).toContain(RULE);
    expect(logger.info).toHaveBeenCalledWith(
      '[kg] usage-earned suppression, the reader on its top hits',
      expect.objectContaining({
        asked: 1,
        helpKindAsked: 1,
        kept: [{ id: RULE, score: SUPPRESSED_KEEP_AT }],
      })
    );
  });

  // MUTATION: serve a held atom on the abstention bar (2) and it goes red.
  it('drops it when the reader scores it under the keep bar, though above abstention', async () => {
    readerScores(SUPPRESSED_KEEP_AT - 1);

    const result = await build(
      makeService([held(), other(1), other(2)], []),
      'live',
      HOOK_UNRANKED_HELP_KINDS
    );

    expect(readerLines().some((l) => l.includes('migrate reset'))).toBe(true);
    expect(result.atomIds).not.toContain(RULE);
    expect(result.atomIds).toEqual(
      expect.arrayContaining(['ka_conv_other_1', 'ka_conv_other_2'])
    );
  });

  it('drops it unread when the reader is off, or fails', async () => {
    readerScores(10);
    const atoms = [held(), other(1)];

    const off = await build(
      makeService(atoms, []),
      undefined,
      HOOK_UNRANKED_HELP_KINDS
    );
    expect(gen).not.toHaveBeenCalled();
    expect(off.atomIds).not.toContain(RULE);

    gen.mockRejectedValue(new Error('429'));
    const failed = await build(
      makeService(atoms, []),
      'live',
      HOOK_UNRANKED_HELP_KINDS
    );
    expect(failed.atomIds).not.toContain(RULE);
  });

  // MUTATION: raise SUPPRESSED_READ_TOP to the whole list and it goes red.
  it('never sends the reader a held atom ranked under the top 3', async () => {
    readerScores(10);
    const atoms = [
      strong(1),
      strong(2),
      strong(3),
      held(['database', 'scope:workspace']),
    ];

    const result = await build(
      makeService(atoms, []),
      'live',
      HOOK_UNRANKED_HELP_KINDS
    );

    expect(readerLines().some((l) => l.includes('migrate reset'))).toBe(false);
    expect(result.atomIds).not.toContain(RULE);
  });

  it('leaves the MCP path alone: no kinds held, nothing to ask', async () => {
    readerScores(9);

    const result = await build(makeService([held(), other(1)], []), 'live');

    expect(result.atomIds).toContain(RULE);
    expect(logger.info).not.toHaveBeenCalledWith(
      '[kg] usage-earned suppression, the reader on its top hits',
      expect.anything()
    );
  });
});

/**
 * A standing rule does not age in ranking: a rule nothing retired must still be
 * able to reach the reader. Dates are relative on purpose, since staleness reads
 * the real clock.
 */
describe('a cold standing rule keeps its rank', () => {
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  const weeksAgo = (weeks: number): string =>
    new Date(Date.now() - weeks * WEEK).toISOString();
  const cold = (): ConventionManifestEntry => ({
    ...rule(),
    created: weeksAgo(30),
    lastAccessedAt: weeksAgo(30),
    lastReinforcedAt: weeksAgo(30),
  });
  const fresh = (n: number): ConventionManifestEntry => ({
    ...other(n),
    created: weeksAgo(0),
    lastAccessedAt: weeksAgo(0),
    lastReinforcedAt: weeksAgo(0),
  });
  const saved = process.env.KG_STANDING_RULES_AGE;

  beforeEach(() => {
    resetAtomSuppressionCache();
    jest.clearAllMocks();
    gen.mockReset();
    delete process.env.KG_STANDING_RULES_AGE;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.KG_STANDING_RULES_AGE;
    else process.env.KG_STANDING_RULES_AGE = saved;
  });

  // MUTATION: drop the standing-rule exemption in `stalenessFactor` and it goes red.
  it('ranks a rule unserved for 30 weeks first when it is the better match', async () => {
    const result = await build(makeService([cold(), fresh(1), fresh(2)], []));

    expect(result.atomIds[0]).toBe(RULE);
  });

  it('is a fair test: with the switch on, the same rule loses to fresher, weaker ones', async () => {
    process.env.KG_STANDING_RULES_AGE = 'on';

    const result = await build(makeService([cold(), fresh(1), fresh(2)], []));

    expect(result.atomIds[0]).not.toBe(RULE);
  });
});
