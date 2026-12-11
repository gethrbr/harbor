/**
 * What the MCP tools reach, `/v1/mcp-proxy/*`, end to end on the test
 * database with a real MCP bearer: record a learning and take it back, save a
 * how-to and open it through recall, ask for knowledge, and report a citation.
 * Plus who the bearer check turns away. Request-shape refusals are left to
 * the route validation's own tests.
 */
import { randomUUID } from 'node:crypto';

import jwt from 'jsonwebtoken';
import request from 'supertest';

import { prisma } from '@/lib/utils/db';

import {
  TEST_JWT_SECRET,
  signedInApp,
  type SignedInApp,
} from '../helpers/signed-in-app';

const MCP_SECRET = 'mcp-proxy-tools-test-secret';

let app: SignedInApp;
let savedSecret: string | undefined;

beforeAll(async () => {
  savedSecret = process.env.MCP_SECRET;
  process.env.MCP_SECRET = MCP_SECRET;
  app = await signedInApp('mcp-tools');
});

afterAll(async () => {
  await app.close();
  if (savedSecret === undefined) delete process.env.MCP_SECRET;
  else process.env.MCP_SECRET = savedSecret;
});

/** An MCP bearer as the CLI mints one, for this person's workspace. */
function mcpBearer(claims: Record<string, unknown> = {}): string {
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

function post(path: string, body: object, bearer = mcpBearer()): request.Test {
  return request(app.server)
    .post(`/v1/mcp-proxy${path}`)
    .set('Authorization', bearer)
    .set('x-mcp-secret', MCP_SECRET)
    .set('x-mcp-session-id', 'sess-proxy-1')
    .send(body);
}

const ORIGIN = 'https://github.com/example/mcp-tools-repo';

beforeAll(async () => {
  const bound = await app.post(
    `/v1/workspaces/${app.workspaceId}/context/repo-bindings`,
    {
      originUrl: ORIGIN,
      spaceId: app.spaceId,
    }
  );
  expect(bound.status).toBe(201);
});

describe('the bearer check', () => {
  it('turns away a call with no bearer', async () => {
    const res = await request(app.server)
      .post('/v1/mcp-proxy/session-learnings/record')
      .send({ sessionId: 's', kind: 'CONVENTION', content: 'x' });

    expect(res.status).toBe(401);
  });

  it('turns away a bearer it cannot verify', async () => {
    const res = await post(
      '/session-learnings/record',
      { sessionId: 's', kind: 'CONVENTION', content: 'x' },
      'Bearer not-a-jwt'
    );

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid or expired token');
  });

  it('turns away a runner token, which is not an MCP token', async () => {
    const res = await post(
      '/session-learnings/record',
      { sessionId: 's', kind: 'CONVENTION', content: 'x' },
      app.auth
    );

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Not an MCP token');
  });

  it('keeps a restricted client from revoking', async () => {
    const res = await post(
      '/session-learnings/revoke',
      { sessionId: 's', id: 'lrn_x' },
      mcpBearer({ provider: 'chatgpt' })
    );

    expect(res.status).toBe(403);
  });

  it('turns away get-knowledge without the shared secret', async () => {
    const res = await request(app.server)
      .post('/v1/mcp-proxy/get-knowledge')
      .set('Authorization', mcpBearer())
      .send({ taskContext: 'deploy the api' });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Unauthorized MCP Proxy request');
  });
});

describe('session learnings', () => {
  it('records a learning, then revokes it by the id it returned', async () => {
    const recorded = await post('/session-learnings/record', {
      sessionId: 'sess-proxy-1',
      kind: 'CONVENTION',
      content: 'Run database migrations with the deploy script, never by hand.',
      originUrl: ORIGIN,
    });
    expect(recorded.status).toBe(200);
    expect(recorded.body.success).toBe(true);

    if (recorded.body.needsCheck) {
      // No AI key: the agent is asked about the rules beside it before
      // anything is saved, so there is nothing to revoke.
      expect(Array.isArray(recorded.body.neighbours)).toBe(true);
      return;
    }
    const shortId = recorded.body.chunk?.shortId as string;
    expect(shortId).toMatch(/^lrn_/);

    const revoked = await post('/session-learnings/revoke', {
      sessionId: 'sess-proxy-1',
      id: shortId,
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body.ok).toBe(true);

    const again = await post('/session-learnings/revoke', {
      sessionId: 'sess-proxy-1',
      id: shortId,
    });
    expect(again.body).toMatchObject({ ok: true, alreadyRevoked: true });
  });

  it('answers not_found for a learning nobody recorded', async () => {
    const res = await post('/session-learnings/revoke', {
      sessionId: 'sess-proxy-empty',
      contentMatch: 'nothing in this workspace says this at all',
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, error: 'not_found' });
  });
});

describe('how-tos and recall', () => {
  it('saves a how-to for the bound repo, lists it in recall, and opens it by title', async () => {
    const saved = await post('/how-tos/save', {
      title: 'Release the API',
      whenToUse: 'a change to the API has to reach production',
      body: '1. Merge to main\n2. Run the deploy job\n3. Watch the health check',
      originUrl: ORIGIN,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({
      created: true,
      live: true,
      version: 1,
    });

    const recall = await post('/get-knowledge', {
      taskContext: 'release the api to production',
      originUrl: ORIGIN,
    });
    expect(recall.status).toBe(200);
    expect(JSON.stringify(recall.body)).toContain('Release the API');

    const opened = await post('/get-knowledge', {
      taskContext: 'open it',
      howTo: 'Release the API',
      originUrl: ORIGIN,
    });
    expect(opened.status).toBe(200);
    expect(opened.body.context).toContain('Run the deploy job');
  });

  it('files a how-to from an unbound repo in the only Space the workspace has', async () => {
    const res = await post('/how-tos/save', {
      title: 'Unbound repo page',
      whenToUse: 'the repo is not bound to any Space',
      body: '1. Do the first thing\n2. Do the second thing',
      originUrl: 'https://github.com/example/unbound-repo',
    });

    expect(res.status).toBe(200);
    const row = await prisma.howTo.findUniqueOrThrow({
      where: { id: res.body.data.id as string },
    });
    expect(row.spaceId).toBe(app.spaceId);
  });

  it('answers when the named how-to does not exist', async () => {
    const res = await post('/get-knowledge', {
      taskContext: 'x',
      howTo: 'No such page title',
      originUrl: ORIGIN,
    });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('No such page title');
  });
});

describe('citations', () => {
  it('takes a citation report and answers 204', async () => {
    const res = await post('/context/citation', { applied: [1], noise: [2] });

    expect(res.status).toBe(204);
  });
});
