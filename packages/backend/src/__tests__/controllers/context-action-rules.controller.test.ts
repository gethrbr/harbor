// `GET /context/action-rules?action=<action>` serves the workspace's rules that
// govern the action BY LABEL (no ranking), masked, cached per person, Space and action. Until a
// workspace's first action-guard sweep, `spend` keeps its first design: a fixed-query recall
// with no process-advice hold and nothing excluded, keeping only rules that ask a person.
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
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  clearActionRulesCache,
  getActionRules,
} from '@/controllers/context-session.controller';
import { ACTION_QUERIES } from '@/lib/kg/action-guard-rules';

const SPEND_RULE =
  "Do not spend model or API budget on test runs or multi-run evaluations without the person's explicit approval first; state the expected cost and get a go-ahead before running them.";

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
const request = (query: Record<string, unknown>): Request =>
  ({ query, headers: {}, body: {} }) as unknown as Request;

beforeEach(() => {
  jest.clearAllMocks();
  clearActionRulesCache();
  resolveMcpProxyIdentity.mockResolvedValue({
    workspaceId: 'ws_1',
    userId: 'user_1',
  });
  resolveContextScope.mockResolvedValue({ resolvedSpaceId: 'proj_1' });
  actionGuardRules.mockResolvedValue({ rules: [], labelled: false });
  buildContextForRun.mockResolvedValue({
    block: '',
    chars: 0,
    atomIds: ['a1', 'a2'],
    atoms: [
      {
        id: 'a1',
        kind: 'CONVENTION',
        title: 't',
        body: SPEND_RULE,
        confidence: 1,
      },
      {
        id: 'a2',
        kind: 'CONVENTION',
        title: 't',
        body: 'Every AI call path must ask the daily spend cap.',
        confidence: 1,
      },
    ],
  });
});

describe('GET /context/action-rules, by label', () => {
  const DEPLOY_RULE =
    'Never `gh run rerun` a failed prod deploy after master has moved.';

  it('serves the labelled rules for the action, masked, with no recall', async () => {
    actionGuardRules.mockResolvedValue({
      labelled: true,
      rules: [
        { id: 'r1', body: DEPLOY_RULE, mode: 'never', names: ['gh run rerun'] },
      ],
    });
    const res = response();
    await getActionRules(
      request({ action: 'deploy', originUrl: 'github.com/acme/app' }),
      res
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: [
        {
          id: 'r1',
          text: `«${DEPLOY_RULE}»`,
          mode: 'never',
          names: ['gh run rerun'],
        },
      ],
    });
    expect(actionGuardRules).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_1',
        spaceId: 'proj_1',
        action: 'deploy',
      })
    );
    expect(buildContextForRun).not.toHaveBeenCalled();
  });

  it('once a workspace is labelled, spend comes from the labels too, even when none govern it', async () => {
    actionGuardRules.mockResolvedValue({ labelled: true, rules: [] });
    const res = response();
    await getActionRules(request({ action: 'spend' }), res);
    expect(res.body).toEqual({ success: true, data: [] });
    expect(buildContextForRun).not.toHaveBeenCalled();
  });

  it('an action other than spend in an unlabelled workspace serves nothing, without a recall', async () => {
    const res = response();
    await getActionRules(request({ action: 'send-outside' }), res);
    expect(res.body).toEqual({ success: true, data: [] });
    expect(buildContextForRun).not.toHaveBeenCalled();
  });
});

describe('GET /context/action-rules, spend before the first sweep', () => {
  it('serves the guard, masked, from a fixed-query recall with no hold and nothing excluded', async () => {
    const res = response();
    await getActionRules(
      request({ action: 'spend', originUrl: 'github.com/acme/app' }),
      res
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: [{ id: 'a1', text: `«${SPEND_RULE}»`, mode: 'ask', names: [] }],
    });
    const args = buildContextForRun.mock.calls[0][0];
    expect(args).toMatchObject({
      workspaceId: 'ws_1',
      spaceId: 'proj_1',
      queryHint: ACTION_QUERIES.spend,
    });
    expect(args.unrankedHelpKinds).toBeUndefined();
    expect(args.excludeAtomIds).toBeUndefined();
    expect(resolveContextScope).toHaveBeenCalledWith(
      expect.objectContaining({
        originUrl: 'github.com/acme/app',
        access: 'read',
      })
    );
  });

  it('answers the second ask from the cache, and a different person is asked again', async () => {
    await getActionRules(request({ action: 'spend' }), response());
    const again = response();
    await getActionRules(request({ action: 'spend' }), again);
    expect(buildContextForRun).toHaveBeenCalledTimes(1);
    expect(again.body).toMatchObject({ cached: true, data: [{ id: 'a1' }] });

    resolveMcpProxyIdentity.mockResolvedValue({
      workspaceId: 'ws_1',
      userId: 'user_2',
    });
    await getActionRules(request({ action: 'spend' }), response());
    expect(buildContextForRun).toHaveBeenCalledTimes(2);
  });

  it('refuses an action it does not know, before any recall', async () => {
    const res = response();
    await getActionRules(request({ action: 'rm -rf /' }), res);
    expect(res.statusCode).toBe(400);
    expect(buildContextForRun).not.toHaveBeenCalled();
  });

  it('says plainly that nothing was stopped when recall fails', async () => {
    buildContextForRun.mockRejectedValue(new Error('db down'));
    const res = response();
    await getActionRules(request({ action: 'spend' }), res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({
      success: false,
      error: expect.stringMatching(/not stopped/),
    });
  });

  it('leaves the answer to the identity seam when there is no identity', async () => {
    resolveMcpProxyIdentity.mockResolvedValue(null);
    const res = response();
    await getActionRules(request({ action: 'spend' }), res);
    expect(buildContextForRun).not.toHaveBeenCalled();
  });
});
