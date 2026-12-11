/**
 * `/v1/context/*` refuses a malformed request with the usual 400 before any
 * handler runs, and passes every body the CLI hooks send.
 *
 * The handlers are stubs that echo what reached them: this is about the
 * schemas in front of them (`context-session.validation.ts`), not the loop.
 */
import express, { type Express, type Request, type Response } from 'express';
import request from 'supertest';

import { loopbackServers } from '../helpers/loopback';

function mockEcho(): jest.Mock {
  return jest.fn(async (req: Request, res: Response) => {
    res.status(200).json({ body: req.body, query: req.query });
  });
}

jest.mock('@/controllers/context-session.controller', () => ({
  postSessionBundle: mockEcho(),
  postSessionReport: mockEcho(),
  postCorrection: mockEcho(),
  getLoopMetrics: mockEcho(),
  getActionRules: mockEcho(),
  postActionFit: mockEcho(),
}));
jest.mock('@/controllers/agent-api.controller', () => ({
  getAgentGuardrails: mockEcho(),
  postAgentGuardrailFires: mockEcho(),
}));
jest.mock('@/controllers/agent-sessions.controller', () => ({
  postAgentSessionEvent: mockEcho(),
}));
jest.mock('@/controllers/handoff.controller', () => ({
  postHandoff: mockEcho(),
  getHandoffs: mockEcho(),
  postHandoffPick: mockEcho(),
}));

import { errorHandler } from '@/middleware/error-handler';
import contextSessionRouter from '@/routes/context-session.routes';

const serve = loopbackServers();

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/v1/context', contextSessionRouter);
  app.use(errorHandler);
  return app;
}

const SESSION = '3f2b9c1e-6a7d-4e8f-9b0a-1c2d3e4f5a6b';
const ORIGIN = 'https://github.com/acme/shop.git';
const HANDOFF_ID = 'clx0123456789abcdefghijkl';

async function post(path: string, body: unknown): Promise<request.Response> {
  return request(await serve(buildApp()))
    .post(`/v1/context${path}`)
    .send(body as object);
}

async function get(path: string): Promise<request.Response> {
  return request(await serve(buildApp())).get(`/v1/context${path}`);
}

function expectRefused(res: request.Response, type: string): void {
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({
    status: 'fail',
    message: 'Validation failed',
    details: { status: 'error', type: `Invalid ${type}` },
  });
}

describe('POST /context/session-bundle', () => {
  // Each shape is one a hook sends: session-context.mjs (first read, delta,
  // restore) and session-toolcontext.mjs (the per-tool pull).
  it.each([
    [
      'first read',
      {
        taskContext: 'fix the checkout total',
        sessionId: SESSION,
        originUrl: ORIGIN,
        cwd: '/Users/dana/shop',
        deadlineMs: 4200,
        agent: 'claude',
        conversation: 'User: hi\nAssistant: hello',
      },
    ],
    [
      'Cursor session start with an empty prompt and no agent',
      { taskContext: '', sessionId: SESSION, originUrl: ORIGIN, agent: null },
    ],
    [
      'delta turn',
      {
        taskContext: 'and the tax line',
        sessionId: SESSION,
        originUrl: ORIGIN,
        charBudget: 2400,
        includeAlwaysInject: false,
        deadlineMs: 0,
        agent: 'codex',
        toolServedKeys: ['mcp-abc#1'],
        conversation: 'User: x',
        thinPrompt: true,
      },
    ],
    ['restore', { restore: true, taskContext: 'continue', sessionId: SESSION }],
    [
      'tool pull',
      {
        taskContext: 'src/cart.ts',
        sessionId: SESSION,
        originUrl: ORIGIN,
        charBudget: 700,
        includeAlwaysInject: false,
        deadlineMs: 900,
        toolContext: true,
        toolPath: 'src/cart.ts',
        lookupTerms: null,
        fileOnlyReads: true,
        agent: 'cursor',
      },
    ],
  ])('passes the %s body', async (_name, body) => {
    const res = await post('/session-bundle', body);
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual(body);
  });

  it('drops a field it does not know rather than refusing it', async () => {
    const res = await post('/session-bundle', {
      taskContext: 'x',
      sessionId: SESSION,
      fromANewerCli: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ taskContext: 'x', sessionId: SESSION });
  });

  it.each([
    ['a missing sessionId', { taskContext: 'x' }],
    ['a blank sessionId', { taskContext: 'x', sessionId: '   ' }],
    ['a numeric taskContext', { taskContext: 42, sessionId: SESSION }],
    [
      'a string charBudget',
      { taskContext: 'x', sessionId: SESSION, charBudget: '2400' },
    ],
    [
      'an oversized sessionId',
      { taskContext: 'x', sessionId: 's'.repeat(201) },
    ],
    [
      'too many lookup terms',
      {
        taskContext: 'x',
        sessionId: SESSION,
        lookupTerms: Array.from({ length: 101 }, (_, i) => `t${i}`),
      },
    ],
    [
      'an agent name that is not a name',
      { taskContext: 'x', sessionId: SESSION, agent: 'Claude Code; rm' },
    ],
  ])('refuses %s', async (_name, body) => {
    expectRefused(await post('/session-bundle', body), 'body');
  });
});

describe('POST /context/session-report', () => {
  it('passes the report a turn end sends', async () => {
    const body = {
      sessionId: SESSION,
      citedOrdinals: [3, 7],
      scraperSentinels: ['harbor'],
      learningRefs: ['lrn_a3f1'],
      mcpServed: [{ sessionKey: 'mcp-1', ordinals: [2] }],
      noiseOrdinals: [1],
      wrongFlags: [{ ordinal: 5, reason: 'deploys moved' }],
      subagentServed: [{ agentId: 'agent-1', ordinals: [1, 2], chars: 900 }],
      interim: true,
    };
    const res = await post('/session-report', body);
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual(body);
  });

  it('passes the drain body with only a session id', async () => {
    expect((await post('/session-report', { sessionId: SESSION })).status).toBe(
      200
    );
  });

  it.each([
    ['no sessionId', { citedOrdinals: [1] }],
    ['ordinals as text', { sessionId: SESSION, citedOrdinals: ['3'] }],
    [
      'a wrong flag with no number',
      { sessionId: SESSION, wrongFlags: [{ reason: 'stale' }] },
    ],
    [
      'too many ordinals',
      { sessionId: SESSION, citedOrdinals: Array(1001).fill(1) },
    ],
  ])('refuses %s', async (_name, body) => {
    expectRefused(await post('/session-report', body), 'body');
  });
});

describe('POST /context/correction', () => {
  it('passes the body the prompt hook sends', async () => {
    const body = {
      sessionId: SESSION,
      originUrl: ORIGIN,
      agent: null,
      said: 'no, use pnpm',
      answer: 'I ran npm install',
    };
    expect((await post('/correction', body)).status).toBe(200);
  });

  it.each([
    ['an empty said', { sessionId: SESSION, said: ' ' }],
    [
      'a said over 4,000 characters',
      { sessionId: SESSION, said: 'a'.repeat(4001) },
    ],
    ['a non-string answer', { sessionId: SESSION, said: 'no', answer: 1 }],
  ])('refuses %s', async (_name, body) => {
    expectRefused(await post('/correction', body), 'body');
  });
});

describe('GET /context/loop-metrics, /action-rules, /guardrails', () => {
  it('passes the queries the CLI sends, as strings', async () => {
    const metrics = await get(
      `/loop-metrics?originUrl=${encodeURIComponent(ORIGIN)}&windowDays=30`
    );
    expect(metrics.status).toBe(200);
    expect(metrics.body.query).toEqual({ originUrl: ORIGIN, windowDays: '30' });
    expect((await get('/action-rules?action=deploy')).status).toBe(200);
    expect((await get('/guardrails?spaces=1')).status).toBe(200);
    expect((await get('/guardrails')).status).toBe(200);
  });

  it.each([
    ['/loop-metrics?windowDays=seven'],
    ['/loop-metrics?windowDays=-1'],
    ['/action-rules'],
    ['/action-rules?action=rm-rf'],
    ['/guardrails?spaces=yes'],
  ])('refuses %s', async (path) => {
    expectRefused(await get(path), 'query');
  });
});

describe('POST /context/action-fit', () => {
  it('passes the body the action hook sends', async () => {
    const body = {
      action: 'push-merge',
      command: 'git push origin main',
      ruleIds: ['ka_conv_1'],
      cwd: '/Users/dana/shop',
      originUrl: ORIGIN,
    };
    expect((await post('/action-fit', body)).status).toBe(200);
  });

  it.each([
    ['an unknown action', { action: 'nuke', command: 'x', ruleIds: [] }],
    ['a blank command', { action: 'deploy', command: ' ', ruleIds: [] }],
    ['numeric rule ids', { action: 'deploy', command: 'x', ruleIds: [1] }],
    ['no rule ids', { action: 'deploy', command: 'x' }],
  ])('refuses %s', async (_name, body) => {
    expectRefused(await post('/action-fit', body), 'body');
  });
});

describe('/context/handoffs', () => {
  const save = {
    originUrl: ORIGIN,
    branch: 'feat/tax',
    headSha: 'a'.repeat(40),
    vendor: 'claude',
    sessionId: SESSION,
    goal: 'Finish the tax line',
    note: 'Goal: ...\nNext: ...',
    gitState: { dirty: ['src/cart.ts'], unpushed: null },
  };

  it('passes the save, list and pick the hook sends', async () => {
    expect((await post('/handoffs', save)).status).toBe(200);
    expect(
      (await post('/handoffs', { ...save, branch: null, headSha: null })).status
    ).toBe(200);
    expect(
      (
        await get(
          `/handoffs?originUrl=${encodeURIComponent(ORIGIN)}&sessionId=${SESSION}`
        )
      ).status
    ).toBe(200);
    expect(
      (await post(`/handoffs/${HANDOFF_ID}/pick`, { vendor: 'codex' })).status
    ).toBe(200);
    expect(
      (await post(`/handoffs/${HANDOFF_ID}/pick`, { vendor: null })).status
    ).toBe(200);
  });

  it.each([
    ['no originUrl', { ...save, originUrl: undefined }],
    ['a numeric goal', { ...save, goal: 7 }],
    [
      'a gitState with a numeric path',
      { ...save, gitState: { dirty: [1], unpushed: 0 } },
    ],
    ['an oversized note', { ...save, note: 'n'.repeat(100_001) }],
  ])('refuses a save with %s', async (_name, body) => {
    expectRefused(await post('/handoffs', body), 'body');
  });

  it('refuses a pick of an id that is not one', async () => {
    expectRefused(
      await post('/handoffs/not-an-id!/pick', { vendor: 'claude' }),
      'params'
    );
  });
});
