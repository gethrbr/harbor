import type { Request, Response } from 'express';

const resolveMcpProxyIdentity = jest.fn();
jest.mock('@/middleware/mcp-proxy-identity', () => ({
  resolveMcpProxyIdentity,
}));

const recordSessionCitation = jest.fn();
jest.mock('@/services/session-citation.service', () => {
  const actual = jest.requireActual('@/services/session-citation.service');
  return {
    ...actual,
    recordSessionCitation,
  };
});

const fileAgentWrongFlags = jest.fn();
jest.mock('@/services/agent-wrong-flag.service', () => ({
  fileAgentWrongFlags: (...args: unknown[]) => fileAgentWrongFlags(...args),
}));

jest.mock('@/lib/utils/db', () => ({ prisma: {} }));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const counter = jest.fn();
jest.mock('@/lib/utils/metrics.util', () => ({
  counter: (...args: unknown[]) => counter(...args),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import { postContextCitation } from '@/controllers/mcp-proxy.controller';

interface TestRes extends Response {
  statusCode: number;
  body: unknown;
  sent: boolean;
}

function mockRes(): TestRes {
  const res = {
    statusCode: 200,
    body: null as unknown,
    sent: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.body = data;
      return res;
    },
    send() {
      res.sent = true;
      return res;
    },
  };
  return res as unknown as TestRes;
}

function mockReq(body: Record<string, unknown>): Request {
  return { headers: {}, body, query: {}, params: {} } as unknown as Request;
}

const CHAT_IDENTITY = {
  workspaceId: 'ws_claim',
  userId: 'user_A',
  agentId: 'user_A',
  agentName: null,
  jti: 'jti_1',
  sessionKey: 'chat_tab_9',
  sessionKeySource: 'MCP_SESSION' as const,
  clientName: null,
  tokenType: 'mcp' as const,
};

beforeEach(() => {
  jest.clearAllMocks();
  counter.mockClear();
  resolveMcpProxyIdentity.mockResolvedValue(CHAT_IDENTITY);
  recordSessionCitation.mockResolvedValue(null);
});

describe('POST /v1/mcp-proxy/context/citation', () => {
  it('records the ordinals against the session from the token CLAIM', async () => {
    const res = mockRes();
    await postContextCitation(
      mockReq({
        applied: [3, 7],
        sessionId: 'someone_elses_session',
        atomIds: ['ka_EVIL'],
      }),
      res
    );

    expect(res.statusCode).toBe(204);
    expect(res.sent).toBe(true);
    expect(recordSessionCitation).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: 'ws_claim',
      userId: 'user_A',
      sessionId: 'chat_tab_9', // the CLAIM, not the body
      surface: 'MCP_TOOL',
      citedOrdinals: [3, 7],
      noiseOrdinals: [],
      wrongFlags: [],
    });
    const arg = recordSessionCitation.mock.calls[0]![1];
    expect(arg).not.toHaveProperty('atomIds');
    expect(arg).not.toHaveProperty('rows');
  });

  it('no-ops (204) on a token with no session claim: the CLI reports via its hook', async () => {
    resolveMcpProxyIdentity.mockResolvedValue({
      ...CHAT_IDENTITY,
      sessionKey: null,
      sessionKeySource: null,
    });
    const res = mockRes();
    await postContextCitation(mockReq({ applied: [3] }), res);

    expect(res.statusCode).toBe(204);
    expect(recordSessionCitation).not.toHaveBeenCalled();
    expect(
      counter.mock.calls.some(
        ([name, tags]) =>
          name === 'kg.citation.dropped' &&
          (tags as { reason?: string })?.reason === 'no_session_claim'
      )
    ).toBe(true);
  });

  it('accepts an empty array: a session that cited nothing is a datapoint', async () => {
    const res = mockRes();
    await postContextCitation(mockReq({ applied: [] }), res);

    expect(res.statusCode).toBe(204);
    expect(recordSessionCitation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ citedOrdinals: [] })
    );
  });

  // An agent with no hook gives the hook's other two
  // answers (4a) on the same call.
  it('passes noise and wrong through, and files the resolved wrong flags as disputes', async () => {
    recordSessionCitation.mockResolvedValue({
      citedAtomIds: ['ka_3'],
      wrongFlags: [{ atomId: 'ka_5', reason: 'deploys moved to ship prod' }],
    });
    const res = mockRes();

    await postContextCitation(
      mockReq({
        applied: [3],
        noise: [1, 2],
        wrong: [{ ordinal: 5, reason: 'deploys moved to ship prod' }],
      }),
      res
    );

    expect(res.statusCode).toBe(204);
    expect(recordSessionCitation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        citedOrdinals: [3],
        noiseOrdinals: [1, 2],
        wrongFlags: [{ ordinal: 5, reason: 'deploys moved to ship prod' }],
      })
    );
    expect(fileAgentWrongFlags).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: 'ws_claim',
      userId: 'user_A',
      sessionId: 'chat_tab_9',
      flags: [{ atomId: 'ka_5', reason: 'deploys moved to ship prod' }],
    });
  });

  it('files no dispute when no wrong flag resolved', async () => {
    recordSessionCitation.mockResolvedValue({
      citedAtomIds: [],
      wrongFlags: [],
    });
    const res = mockRes();

    await postContextCitation(
      mockReq({
        applied: [],
        wrong: [{ ordinal: 99, reason: 'never served' }],
      }),
      res
    );

    expect(res.statusCode).toBe(204);
    expect(fileAgentWrongFlags).not.toHaveBeenCalled();
  });

  it('400s a non-array `applied` rather than guessing at it', async () => {
    const res = mockRes();
    await postContextCitation(mockReq({ applied: '3 and 7' }), res);

    expect(res.statusCode).toBe(400);
    expect(recordSessionCitation).not.toHaveBeenCalled();
  });

  it('does not proceed when auth fails', async () => {
    resolveMcpProxyIdentity.mockImplementation(
      async (_req: Request, res: Response) => {
        res.status(401).json({ success: false });
        return null;
      }
    );
    const res = mockRes();
    await postContextCitation(mockReq({ applied: [1] }), res);

    expect(res.statusCode).toBe(401);
    expect(recordSessionCitation).not.toHaveBeenCalled();
  });

  it('a recording failure still returns 204: telemetry cannot fail its carrier', async () => {
    // `recordSessionCitation` is contractually non-throwing, but the endpoint
    // must not DEPEND on that: a completed task must never fail because the
    // citation riding it hit a dead database.
    recordSessionCitation.mockRejectedValue(new Error('db down'));
    const res = mockRes();

    await postContextCitation(mockReq({ applied: [1] }), res);

    expect(res.statusCode).toBe(204);
    expect(
      counter.mock.calls.some(
        ([name, tags]) =>
          name === 'kg.citation.dropped' &&
          (tags as { reason?: string })?.reason === 'endpoint_error'
      )
    ).toBe(true);
  });
});
