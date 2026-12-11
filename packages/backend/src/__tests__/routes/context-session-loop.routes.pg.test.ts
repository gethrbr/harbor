/**
 * The CLI hooks' loop, `/v1/context/*`, end to end on the test database with
 * a real MCP bearer: a session asks for its bundle, pulls rules for a file,
 * is restored after a compaction, reports what it cited, records a correction,
 * posts its lifecycle events, and reads its loop metrics and guardrails.
 * Request-shape refusals are left to the route validation's own tests.
 */
import { randomUUID } from 'node:crypto';

import jwt from 'jsonwebtoken';
import request from 'supertest';

import { runContextOutboxTick } from '@/jobs/context-outbox.worker';
import { prisma } from '@/lib/utils/db';

import {
  TEST_JWT_SECRET,
  signedInApp,
  type SignedInApp,
} from '../helpers/signed-in-app';

let app: SignedInApp;
const ORIGIN = 'https://github.com/example/loop-repo';
const SESSION = `sess-loop-${randomUUID()}`;

beforeAll(async () => {
  app = await signedInApp('loop');
  const bound = await app.post(
    `/v1/workspaces/${app.workspaceId}/context/repo-bindings`,
    {
      originUrl: ORIGIN,
      spaceId: app.spaceId,
    }
  );
  expect(bound.status).toBe(201);
  for (const body of [
    'Run database migrations with the deploy script, never by hand.',
    'Every API handler returns the success envelope with a data field.',
  ]) {
    const created = await app.post(
      `/v1/workspaces/${app.workspaceId}/context/conventions`,
      {
        body,
        category: 'WORKFLOW',
        status: 'ACTIVE',
      }
    );
    expect(created.status).toBe(201);
  }
  const alwaysOn = await app.post(
    `/v1/workspaces/${app.workspaceId}/context/always-on-rules`,
    {
      body: 'Answer the person in English.',
    }
  );
  expect(alwaysOn.status).toBe(201);
  // Write the rules into the knowledge graph, as the outbox worker does.
  // Other files' rows share the outbox, so drain it rather than tick a fixed count.
  for (let tick = 0; tick < 200; tick++) {
    if ((await runContextOutboxTick()).claimed === 0) break;
  }
});

afterAll(async () => {
  await app.close();
});

function bearer(claims: Record<string, unknown> = {}): string {
  return `Bearer ${jwt.sign(
    {
      sub: app.userId,
      workspaceId: app.workspaceId,
      agentName: 'Claude Code',
      type: 'mcp',
      provider: 'claude_code',
      jti: randomUUID(),
      ...claims,
    },
    TEST_JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' }
  )}`;
}

function post(path: string, body: object, auth = bearer()): request.Test {
  return request(app.server)
    .post(`/v1/context${path}`)
    .set('Authorization', auth)
    .send(body);
}

function get(path: string, auth = bearer()): request.Test {
  return request(app.server)
    .get(`/v1/context${path}`)
    .set('Authorization', auth);
}

describe('the session bundle', () => {
  it('turns away a call with no MCP bearer', async () => {
    const res = await request(app.server)
      .post('/v1/context/session-bundle')
      .send({ taskContext: 'x', sessionId: 's' });

    expect(res.status).toBe(401);
  });

  it('serves the rules that match a prompt, and the standing rule, on the first turn', async () => {
    const res = await post('/session-bundle', {
      taskContext: 'how do I run the database migrations for the deploy',
      sessionId: SESSION,
      originUrl: ORIGIN,
      agent: 'claude',
    });

    expect(res.status).toBe(200);
    expect(res.body.block).toContain('Answer the person in English.');
    expect(res.body.atomIds.length).toBeGreaterThan(0);
  });

  it('answers a later turn without the standing rules', async () => {
    const res = await post('/session-bundle', {
      taskContext: 'what shape does an API handler return',
      sessionId: SESSION,
      originUrl: ORIGIN,
      includeAlwaysInject: false,
      charBudget: 2000,
    });

    expect([200, 204]).toContain(res.status);
    expect(JSON.stringify(res.body ?? {})).not.toContain(
      'Answer the person in English.'
    );
  });

  it('answers a thin prompt with the turn before it to search on', async () => {
    const res = await post('/session-bundle', {
      taskContext: 'continue',
      conversation:
        'We were about to run the database migrations with the deploy script.',
      thinPrompt: true,
      sessionId: SESSION,
      originUrl: ORIGIN,
      includeAlwaysInject: false,
    });

    expect([200, 204]).toContain(res.status);
  });

  it('pulls the rules for a file a tool touched', async () => {
    const res = await post('/session-bundle', {
      taskContext: 'editing the deploy script',
      // A session of its own: a pull leaves out what its session already holds.
      sessionId: `sess-pull-${randomUUID()}`,
      originUrl: ORIGIN,
      toolContext: true,
      toolPath: 'scripts/deploy.sh',
      lookupTerms: ['migrations'],
      includeAlwaysInject: false,
    });

    // A pull needs no reader verdict, so the rule naming the searched word is served.
    expect(res.status).toBe(200);
    expect(res.body.block).toContain('migrations');
    expect(res.body.receipt).toEqual(expect.any(Object));
  });

  it('restores what the session held after a compaction', async () => {
    const res = await post('/session-bundle', {
      taskContext: 'continue',
      sessionId: SESSION,
      originUrl: ORIGIN,
      restore: true,
    });

    expect([200, 204]).toContain(res.status);
  });

  it('serves the always-on rules alone on an empty prompt at session start', async () => {
    const res = await post('/session-bundle', {
      taskContext: '',
      sessionId: `sess-empty-${randomUUID()}`,
      originUrl: ORIGIN,
    });

    expect([200, 204]).toContain(res.status);
  });
});

describe('the session report', () => {
  it('takes the cited ordinals and the learning refs of a finished turn', async () => {
    const res = await post('/session-report', {
      sessionId: SESSION,
      citedOrdinals: [1],
      noiseOrdinals: [2],
      learningRefs: [],
      interim: false,
    });

    expect(res.status).toBeLessThan(300);
  });

  it('takes an interim report for a session that served nothing', async () => {
    const res = await post('/session-report', {
      sessionId: `sess-none-${randomUUID()}`,
      interim: true,
    });

    expect(res.status).toBeLessThan(300);
  });
});

describe('corrections, metrics and guardrails', () => {
  it('turns away a correction from a restricted client', async () => {
    const res = await post(
      '/correction',
      { sessionId: SESSION, said: 'no, use pnpm', answer: 'ok' },
      bearer({ provider: 'chatgpt' })
    );

    expect(res.status).toBe(403);
  });

  it('records what the person said to correct the agent', async () => {
    const res = await post('/correction', {
      sessionId: SESSION,
      originUrl: ORIGIN,
      agent: 'claude',
      said: 'No, we never run migrations by hand. Use the deploy script.',
      answer: 'Understood, I will use the deploy script.',
    });

    expect(res.status).toBeLessThan(300);
  });

  it('reads the loop metrics for the repo', async () => {
    const res = await get(
      `/loop-metrics?originUrl=${encodeURIComponent(ORIGIN)}`
    );

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("hands the agent the workspace's guardrails", async () => {
    const res = await get(
      `/guardrails?originUrl=${encodeURIComponent(ORIGIN)}`
    );

    expect(res.status).toBe(200);
  });
});

describe('agent session events', () => {
  it('records a session start, a prompt with tool counts, and the stop', async () => {
    const sessionId = `sess-events-${randomUUID()}`;
    for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
      const res = await post('/agent/sessions/events', {
        vendor: 'claude',
        sessionId,
        event,
        repo: 'example/loop-repo',
        branch: 'main',
        toolCalls: event === 'UserPromptSubmit' ? 3 : 0,
      });
      expect(res.status).toBeLessThan(300);
    }

    const rows = await prisma.agentSession.findMany({
      where: { workspaceId: app.workspaceId },
    });
    expect(rows.length).toBeGreaterThan(0);
  });
});
