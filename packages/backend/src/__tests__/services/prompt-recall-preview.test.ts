// The app's typing preview (`previewPromptRecall`) and the prompt hook's
// `POST /context/session-bundle` share one selection (`pickPromptRecall`). The
// preview must pick what the bundle picks for the same words, folder and agent,
// and must record nothing: no served-set row, no retrieval touch, no write of
// any kind, no counter and no paid model call.
//
// Every store is a fake: the database is a recording proxy, the knowledge
// graph a deterministic ranker over a five-rule corpus.
import type { Request, Response } from 'express';

import { counter, snapshotCounters } from '@/lib/utils/metrics.util';

/** Every write any fake model received, as `model.method`. */
const writes: string[] = [];
const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  '$executeRaw',
  '$executeRawUnsafe',
  '$transaction',
]);

/** Rows the reads answer with, by model. */
const rows: Record<string, unknown[]> = {};

jest.mock('@/lib/utils/db', () => {
  const model = (name: string): unknown =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => {
          if (WRITE_METHODS.has(method)) {
            return jest.fn(async () => {
              writes.push(`${name}.${method}`);
              return {};
            });
          }
          if (method === 'findMany') {
            return jest.fn(async () => rows[name] ?? []);
          }
          if (method === 'findUnique' || method === 'findFirst') {
            return jest.fn(async () =>
              name === 'workspace' ? { contextCharBudget: 6000 } : null
            );
          }
          if (method === 'count') return jest.fn(async () => 0);
          return jest.fn(async () => null);
        },
      }
    );
  const prisma = new Proxy(
    {},
    {
      get: (_t, name: string) =>
        WRITE_METHODS.has(name)
          ? jest.fn(async () => {
              writes.push(name);
              return 0;
            })
          : model(name),
    }
  );
  return { prisma };
});

const resolveMcpProxyIdentity = jest.fn();
jest.mock('@/middleware/mcp-proxy-identity', () => ({
  resolveMcpProxyIdentity: (...args: unknown[]) =>
    resolveMcpProxyIdentity(...args),
}));

const resolveContextScope = jest.fn();
jest.mock('@/services/context-scope-resolver', () => ({
  resolveContextScope: (...args: unknown[]) => resolveContextScope(...args),
  withheldSpaceName: jest.fn().mockResolvedValue(null),
}));

const nativeRuleAtomIds = jest.fn();
jest.mock('@/services/native-rules.service', () => ({
  nativeRuleAtomIds: (...args: unknown[]) => nativeRuleAtomIds(...args),
  parseHostAgent: (value: unknown) =>
    value === 'claude' || value === 'codex' ? value : null,
}));

const appendSessionRetrieval = jest.fn();
const assignSessionOrdinals = jest.fn();
jest.mock('@/services/session-retrieval-log.service', () => ({
  appendSessionRetrieval: (...args: unknown[]) =>
    appendSessionRetrieval(...args),
  sessionOrdinalAssigner: () => assignSessionOrdinals,
}));

jest.mock('@/services/session-citation.service', () => ({
  citationPromptShown: () => true,
}));

jest.mock('@/services/personal-preferences.service', () => ({
  ...jest.requireActual('@/services/personal-preferences.service'),
  preferenceLinesForServe: jest.fn().mockResolvedValue([]),
}));

jest.mock('@/controllers/how-to-proxy.controller', () => ({
  howToTitlesFor: jest.fn().mockResolvedValue([]),
}));

jest.mock('@/lib/kg/inferred-scope-note', () => ({
  inferredScopeNote: jest.fn().mockResolvedValue(null),
  withInferredScopeNote: (block: string) => block,
}));

jest.mock('@/lib/kg/model-transport-mask', () => ({
  modelTransportMasker: jest.fn().mockResolvedValue({
    text: (v: string) => v,
    deep: <T>(v: T) => v,
  }),
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

interface Rule {
  id: string;
  body: string;
  pinned?: boolean;
}

const CORPUS: readonly Rule[] = [
  { id: 'pin_1', body: 'Answer in plain words.', pinned: true },
  { id: 'rule_pnpm', body: 'Use pnpm in this repo, never npm install.' },
  { id: 'rule_tests', body: 'Run the backend tests with jest before a push.' },
  { id: 'rule_native', body: 'Install packages with pnpm only.' },
  { id: 'rule_css', body: 'Colours come from tailwind tokens.' },
];

interface FakeArgs {
  queryHint?: string;
  excludeAtomIds?: readonly string[];
  maxRankedAtoms?: number;
  includeAlwaysInject?: boolean;
  relevanceSuppressed?: boolean;
  assignOrdinals?: (ids: string[]) => Promise<number[]>;
}

/** A ranker that picks by shared words, as deterministic as the real one. */
const buildContextForRun = jest.fn(async (args: FakeArgs) => {
  // A metric inside the ranking, as the real one emits `kg.inject.*`.
  counter('test.rank.calls');
  const words = new Set((args.queryHint ?? '').toLowerCase().split(/\W+/));
  const held = new Set(args.excludeAtomIds ?? []);
  const ranked = args.relevanceSuppressed
    ? []
    : CORPUS.filter(
        (rule) =>
          !rule.pinned &&
          !held.has(rule.id) &&
          rule.body
            .toLowerCase()
            .split(/\W+/)
            .some((w) => w.length > 4 && words.has(w))
      ).slice(0, args.maxRankedAtoms ?? 6);
  const pinned =
    args.includeAlwaysInject === false ? [] : CORPUS.filter((r) => r.pinned);
  const picked = [...pinned, ...ranked];
  const atomIds = picked.map((r) => r.id);
  const ordinals = args.assignOrdinals
    ? await args.assignOrdinals(atomIds)
    : undefined;
  const block =
    picked.length > 0
      ? `<knowledge_graph>${picked.map((r) => r.body).join('\n')}</knowledge_graph>`
      : '';
  return {
    block,
    chars: block.length,
    atomIds,
    ...(ordinals ? { ordinals } : {}),
    atoms: picked.map((r) => ({
      id: r.id,
      title: r.body.slice(0, 80),
      kind: 'CONVENTION',
      body: r.body,
      confidence: 1,
    })),
    selectionScores: [...pinned.map(() => -1), ...ranked.map(() => 1)],
  };
});
const recordSuccessfulInjection = jest.fn().mockResolvedValue(undefined);
const embedQuery = jest.fn();

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => ({
      buildContextForRun,
      recordSuccessfulInjection,
      embedQuery,
      resolveTransportPrincipal: jest
        .fn()
        .mockResolvedValue({ kind: 'user', userId: 'user_1' }),
    }),
  },
}));

import { postSessionBundle } from '@/controllers/context-session.controller';
import { previewPromptRecall } from '@/services/prompt-recall.service';

type Res = Response & { statusCode: number; body: unknown };
function response(): Res {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end() {
      return this;
    },
  };
  return res as unknown as Res;
}

const ORIGIN = 'github.com/acme/shop';

async function bundleFor(
  taskContext: string,
  agent = 'codex'
): Promise<{ atomIds: string[] }> {
  const res = response();
  await postSessionBundle(
    {
      headers: {},
      body: { taskContext, sessionId: 'sess_1', originUrl: ORIGIN, agent },
    } as unknown as Request,
    res
  );
  if (res.statusCode === 204) return { atomIds: [] };
  expect(res.statusCode).toBe(200);
  return res.body as { atomIds: string[] };
}

function previewFor(taskContext: string, agent = 'codex') {
  return previewPromptRecall({
    workspaceId: 'ws_1',
    userId: 'user_1',
    taskContext,
    originUrl: ORIGIN,
    agent,
  });
}

/** The arguments that decide the picks, without the per-call ones. */
function selectionArgs(call: unknown): Record<string, unknown> {
  const {
    deadlineAt: _deadline,
    assignOrdinals: _ordinals,
    citationPrompt: _citation,
    rerankMode: _rerank,
    paidEmbed: _embed,
    principal: _principal,
    ...rest
  } = call as Record<string, unknown>;
  return rest;
}

beforeEach(() => {
  jest.clearAllMocks();
  // The hook's reader is off unless the environment turns it on.
  delete process.env.KG_RERANK_MODE;
  writes.length = 0;
  for (const key of Object.keys(rows)) delete rows[key];
  resolveMcpProxyIdentity.mockResolvedValue({
    workspaceId: 'ws_1',
    userId: 'user_1',
    provider: null,
  });
  resolveContextScope.mockResolvedValue({
    resolvedSpaceId: 'space_shop',
    resolutionSource: 'repo-binding',
    resolvedRepoBindingId: 'binding_shop',
  });
  // Codex read `rule_native` from the repo's AGENTS.md at start.
  nativeRuleAtomIds.mockImplementation(
    async (_db: unknown, q: { agent: string | null }) =>
      q.agent === 'codex' ? ['rule_native'] : []
  );
  assignSessionOrdinals.mockImplementation(async (ids: string[]) =>
    ids.map((_, i) => i + 1)
  );
  appendSessionRetrieval.mockResolvedValue(undefined);
});

describe('previewPromptRecall', () => {
  it.each([
    ['a ranked prompt', 'how do I install packages with pnpm here', 'codex'],
    ['another agent', 'how do I install packages with pnpm here', 'claude'],
    ['a prompt nothing matches', 'what is the weather like today', 'codex'],
    ['a low-signal prompt', 'hi', 'codex'],
  ])(
    'picks what the session bundle picks: %s',
    async (_name, prompt, agent) => {
      const bundle = await bundleFor(prompt, agent);
      const bundleArgs = buildContextForRun.mock.calls[0]![0];
      const preview = await previewFor(prompt, agent);
      const previewArgs = buildContextForRun.mock.calls[1]![0];

      expect(preview.rules.map((r) => r.id)).toEqual(bundle.atomIds);
      expect(preview.total).toBe(bundle.atomIds.length);
      expect(selectionArgs(previewArgs)).toEqual(selectionArgs(bundleArgs));
    }
  );

  it('leaves out the rules the agent read from its own rules file', async () => {
    const preview = await previewFor(
      'how do I install packages with pnpm here',
      'codex'
    );
    expect(preview.rules.map((r) => r.id)).toEqual(['pin_1', 'rule_pnpm']);
    const preview2 = await previewFor(
      'how do I install packages with pnpm here',
      'claude'
    );
    expect(preview2.rules.map((r) => r.id)).toContain('rule_native');
  });

  it('says what each rule is, its reach and whether it is standing', async () => {
    rows.convention = [
      { id: 'pin_1', scopeLevel: 'WORKSPACE' },
      { id: 'rule_pnpm', scopeLevel: 'PROJECT' },
    ];
    const preview = await previewFor('install packages with pnpm here please');
    expect(preview.rules).toEqual([
      {
        id: 'pin_1',
        title: 'Answer in plain words.',
        text: 'Answer in plain words.',
        kind: 'CONVENTION',
        scope: 'workspace',
        alwaysOn: true,
      },
      {
        id: 'rule_pnpm',
        title: 'Use pnpm in this repo, never npm install.',
        text: 'Use pnpm in this repo, never npm install.',
        kind: 'CONVENTION',
        scope: 'project',
        alwaysOn: false,
      },
    ]);
    expect(preview.lowSignal).toBe(false);
  });

  it('writes nothing, counts nothing and pays for no model', async () => {
    const before = snapshotCounters('test.rank');
    await previewFor('how do I install packages with pnpm here');

    expect(writes).toEqual([]);
    expect(appendSessionRetrieval).not.toHaveBeenCalled();
    expect(recordSuccessfulInjection).not.toHaveBeenCalled();
    // Its ordinals are a stand-in; the session's own assigner is never read.
    expect(assignSessionOrdinals).not.toHaveBeenCalled();
    expect(snapshotCounters('test.rank')).toEqual(before);
    const args = buildContextForRun.mock.calls[0]![0] as unknown as Record<
      string,
      unknown
    >;
    expect(args.rerankMode).toBe('off');
    expect(args.paidEmbed).toBe('never');
    expect(args.citationPrompt).toBeUndefined();
  });

  it('the session bundle still records what it served', async () => {
    const before = snapshotCounters('test.rank');
    await bundleFor('how do I install packages with pnpm here');
    expect(appendSessionRetrieval).toHaveBeenCalledTimes(1);
    expect(appendSessionRetrieval.mock.calls[0]![1]).toMatchObject({
      sessionId: 'sess_1',
      atomIds: ['pin_1', 'rule_pnpm'],
    });
    expect(recordSuccessfulInjection).toHaveBeenCalledTimes(1);
    expect(assignSessionOrdinals).toHaveBeenCalledTimes(1);
    expect(snapshotCounters('test.rank')).not.toEqual(before);
    const args = buildContextForRun.mock.calls[0]![0] as unknown as Record<
      string,
      unknown
    >;
    expect(args.paidEmbed).toBeUndefined();
  });
});
