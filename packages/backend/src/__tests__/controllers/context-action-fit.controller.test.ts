// `POST /context/action-fit` says which of the rules the machine is
// about to show apply to this exact call. Only ids the caller may read are judged, from the
// server's own text; a failure is a 503 the machine reads as "show nothing".
import type { Request, Response } from 'express';

const resolveMcpProxyIdentity = jest.fn();
jest.mock('@/middleware/mcp-proxy-identity', () => ({
  resolveMcpProxyIdentity: (...args: unknown[]) =>
    resolveMcpProxyIdentity(...args),
}));

const resolveContextScope = jest.fn();
jest.mock('@/services/context-scope-resolver', () => ({
  resolveContextScope: (...args: unknown[]) => resolveContextScope(...args),
}));

const buildContextForRun = jest.fn();
const actionGuardRules = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => ({
      buildContextForRun,
      actionGuardRules,
      resolveTransportPrincipal: jest
        .fn()
        .mockResolvedValue({ kind: 'system', reason: 'test' }),
    }),
  },
}));

jest.mock('@/lib/kg/model-transport-mask', () => ({
  modelTransportMasker: jest.fn().mockResolvedValue({
    text: (v: string) => v,
    deep: <T>(v: T) => v,
    rows: (items: Array<Record<string, unknown>>, fields: readonly string[]) =>
      items.map((item) => {
        const next = { ...item };
        for (const f of fields)
          if (typeof next[f] === 'string') next[f] = `«${next[f] as string}»`;
        return next;
      }),
  }),
}));

jest.mock('@/services/session-retrieval-log.service', () => ({}));
jest.mock('@/services/session-citation.service', () => ({}));
jest.mock('@/services/knowledge-graph.service', () => ({}));
jest.mock('@/lib/utils/db', () => ({
  prisma: {
    workspace: {
      findUnique: jest.fn().mockResolvedValue({ contextCharBudget: 6000 }),
    },
  },
}));
const fitActionRules = jest.fn();
jest.mock('@/lib/kg/action-fit', () => ({
  ACTION_FIT_COMMAND_CHARS: 2000,
  ACTION_FIT_MAX_RULES: 40,
  fitActionRules: (...args: unknown[]) => fitActionRules(...args),
}));
jest.mock('@/lib/kg/workspace-people', () => ({
  workspacePii: jest.fn().mockResolvedValue({ kind: 'test-pii' }),
}));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  clearActionFitCache,
  postActionFit,
} from '@/controllers/context-session.controller';

type Res = Response & { statusCode: number; body: unknown };
function response(): Res {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res as unknown as Res;
}
const request = (body: Record<string, unknown>): Request =>
  ({ query: {}, headers: {}, body }) as unknown as Request;

const PUSH = 'git push origin feat/x';
const LABELLED = [
  {
    id: 'r1',
    body: 'Never push unless CI is green.',
    mode: 'never',
    names: [],
  },
  { id: 'r2', body: 'Cancel CI runs on a test PR.', mode: 'step', names: [] },
];

beforeEach(() => {
  jest.clearAllMocks();
  clearActionFitCache();
  resolveMcpProxyIdentity.mockResolvedValue({
    workspaceId: 'ws_1',
    userId: 'user_1',
  });
  resolveContextScope.mockResolvedValue({ resolvedSpaceId: 'proj_1' });
  actionGuardRules.mockResolvedValue({ labelled: true, rules: LABELLED });
  fitActionRules.mockResolvedValue(['r1']);
});

describe('POST /context/action-fit', () => {
  it("judges the sent ids from the server's own rule text and answers the ids that apply", async () => {
    const res = response();
    await postActionFit(
      request({
        action: 'push-merge',
        command: PUSH,
        cwd: '/r',
        ruleIds: ['r1', 'r2'],
      }),
      res
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: ['r1'] });
    expect(fitActionRules).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'push-merge',
        command: PUSH,
        cwd: '/r',
        rules: [
          { id: 'r1', body: LABELLED[0]!.body },
          { id: 'r2', body: LABELLED[1]!.body },
        ],
        pii: { kind: 'test-pii' },
        meter: {
          workspaceId: 'ws_1',
          userId: 'user_1',
          feature: 'kg_rerank',
        },
      })
    );
  });

  it("drops an id outside the caller's rules, so no other text is judged or echoed", async () => {
    await postActionFit(
      request({
        action: 'push-merge',
        command: PUSH,
        ruleIds: ['r2', 'other-space'],
      }),
      response()
    );
    expect(fitActionRules.mock.calls[0][0].rules).toEqual([
      { id: 'r2', body: LABELLED[1]!.body },
    ]);
  });

  it('passes the ids through unjudged in a workspace with no labels yet', async () => {
    actionGuardRules.mockResolvedValue({ labelled: false, rules: [] });
    const res = response();
    await postActionFit(
      request({ action: 'spend', command: 'node bench.mjs', ruleIds: ['a1'] }),
      res
    );
    expect(res.body).toEqual({ success: true, data: ['a1'] });
    expect(fitActionRules).not.toHaveBeenCalled();
  });

  it('answers the same call again from the cache, and a new command is judged', async () => {
    const body = { action: 'push-merge', command: PUSH, ruleIds: ['r1', 'r2'] };
    await postActionFit(request(body), response());
    const again = response();
    await postActionFit(request(body), again);
    expect(again.body).toMatchObject({ cached: true, data: ['r1'] });
    expect(fitActionRules).toHaveBeenCalledTimes(1);
    await postActionFit(
      request({ ...body, command: 'git push origin main' }),
      response()
    );
    expect(fitActionRules).toHaveBeenCalledTimes(2);
  });

  it('refuses a bad action or body before any model call', async () => {
    const bad = response();
    await postActionFit(
      request({ action: 'rm -rf /', command: PUSH, ruleIds: [] }),
      bad
    );
    expect(bad.statusCode).toBe(400);
    const noCmd = response();
    await postActionFit(
      request({ action: 'push-merge', command: ' ', ruleIds: ['r1'] }),
      noCmd
    );
    expect(noCmd.statusCode).toBe(400);
    const badIds = response();
    await postActionFit(
      request({ action: 'push-merge', command: PUSH, ruleIds: [1] }),
      badIds
    );
    expect(badIds.statusCode).toBe(400);
    expect(fitActionRules).not.toHaveBeenCalled();
  });

  it('answers 503, saying nothing was stopped, when the model fails, and caches nothing', async () => {
    fitActionRules.mockRejectedValueOnce(new Error('timeout'));
    const res = response();
    await postActionFit(
      request({ action: 'push-merge', command: PUSH, ruleIds: ['r1'] }),
      res
    );
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({
      success: false,
      error: expect.stringMatching(/not stopped/),
    });
    await postActionFit(
      request({ action: 'push-merge', command: PUSH, ruleIds: ['r1'] }),
      response()
    );
    expect(fitActionRules).toHaveBeenCalledTimes(2);
  });

  it('leaves the answer to the identity seam when there is no identity', async () => {
    resolveMcpProxyIdentity.mockResolvedValue(null);
    await postActionFit(
      request({ action: 'push-merge', command: PUSH, ruleIds: ['r1'] }),
      response()
    );
    expect(fitActionRules).not.toHaveBeenCalled();
  });
});
