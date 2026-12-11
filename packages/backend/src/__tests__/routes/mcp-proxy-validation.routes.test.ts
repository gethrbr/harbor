/**
 * `/v1/mcp-proxy/*` refuses a malformed request with the usual 400 before any
 * handler runs, and passes every body Harbor's MCP tools send
 * (`packages/mcp-server/src/tools/`). The handlers are stubs.
 */
import express, { type Express, type Request, type Response } from 'express';
import request from 'supertest';

import { loopbackServers } from '../helpers/loopback';

function mockEcho(): jest.Mock {
  return jest.fn(async (req: Request, res: Response) => {
    res.status(200).json({ body: req.body });
  });
}

jest.mock('@/controllers/handoff-proxy.controller', () => ({
  postHandoffProxy: mockEcho(),
}));
jest.mock('@/controllers/how-to-proxy.controller', () => ({
  saveHowToProxy: mockEcho(),
}));
jest.mock('@/controllers/mcp-proxy.controller', () => ({
  getKnowledgeProxy: mockEcho(),
  postContextCitation: mockEcho(),
}));
jest.mock('@/controllers/mcp-setup.controller', () => ({
  revokeOwnMcpToken: mockEcho(),
}));
jest.mock('@/controllers/staging.controller', () => ({
  recordLearningProxy: mockEcho(),
  revokeLearningProxy: mockEcho(),
}));

import { errorHandler } from '@/middleware/error-handler';
import mcpProxyRouter from '@/routes/mcp-proxy.routes';

const serve = loopbackServers();
const MCP_SECRET = 'mcp-proxy-validation-test-secret-32chars';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/v1/mcp-proxy', mcpProxyRouter);
  app.use(errorHandler);
  return app;
}

async function post(path: string, body: unknown): Promise<request.Response> {
  return request(await serve(buildApp()))
    .post(`/v1/mcp-proxy${path}`)
    .set('x-mcp-secret', MCP_SECRET)
    .send(body as object);
}

function expectRefused(res: request.Response): void {
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({
    status: 'fail',
    message: 'Validation failed',
    details: { status: 'error', type: 'Invalid body' },
  });
}

const SESSION = 'mcp-session-7f3a';

describe('/v1/mcp-proxy request schemas', () => {
  const originalSecret = process.env.MCP_SECRET;
  beforeAll(() => {
    process.env.MCP_SECRET = MCP_SECRET;
  });
  afterAll(() => {
    process.env.MCP_SECRET = originalSecret;
  });

  describe('POST /session-learnings/record', () => {
    const record = {
      sessionId: SESSION,
      kind: 'CONVENTION',
      content: 'When adding a route: validate its body with zod, because...',
      domain: 'ENGINEERING',
      evidence: {
        files: ['src/routes/kg.routes.ts'],
        snippets: ['validateSchema(schema, "body")'],
        atomIds: ['ka_conv_1'],
        statedBy: 'always validate the body',
      },
      scope: { level: 'space', spaceId: 'clx0123456789abcdefghijkl' },
      until: '2026-12-31',
      replaces: 'lrn_a3f1',
      checked: [{ against: 'ka_conv_2', relation: 'narrower' }],
      originUrl: 'https://github.com/acme/shop.git',
    };

    it('passes the body harbor_record_learning sends', async () => {
      const res = await post('/session-learnings/record', record);
      expect(res.status).toBe(200);
      expect(res.body.body).toEqual(record);
    });

    it('passes a bare preference and the released Project scope', async () => {
      expect(
        (
          await post('/session-learnings/record', {
            sessionId: SESSION,
            kind: 'PREFERENCE',
            content: 'I prefer pnpm',
          })
        ).status
      ).toBe(200);
      expect(
        (
          await post('/session-learnings/record', {
            ...record,
            scope: { level: 'project', projectId: 'p1' },
          })
        ).status
      ).toBe(200);
    });

    it.each([
      ['an unknown kind', { ...record, kind: 'RUMOUR' }],
      ['no sessionId', { ...record, sessionId: undefined }],
      ['an empty content', { ...record, content: '   ' }],
      ['an oversized content', { ...record, content: 'x'.repeat(8_001) }],
      ['a string autoPost', { ...record, autoPost: 'true' }],
      [
        'a scope with an extra field',
        { ...record, scope: { level: 'workspace', spaceId: 'x' } },
      ],
      [
        'six checked answers',
        {
          ...record,
          checked: Array(6).fill({ against: 'a', relation: 'same' }),
        },
      ],
      [
        'evidence files as one string',
        { ...record, evidence: { files: 'src/a.ts' } },
      ],
    ])('refuses %s', async (_name, body) => {
      expectRefused(await post('/session-learnings/record', body));
    });
  });

  describe('POST /session-learnings/revoke', () => {
    it('passes the body harbor_revoke_learning sends', async () => {
      expect(
        (
          await post('/session-learnings/revoke', {
            sessionId: SESSION,
            id: 'lrn_a3f1',
            reason: 'we moved to pnpm',
          })
        ).status
      ).toBe(200);
    });

    it.each([
      ['a numeric id', { sessionId: SESSION, id: 7 }],
      [
        'a contentMatch over 200',
        { sessionId: SESSION, contentMatch: 'w'.repeat(201) },
      ],
      ['no sessionId', { id: 'lrn_a3f1' }],
    ])('refuses %s', async (_name, body) => {
      expectRefused(await post('/session-learnings/revoke', body));
    });
  });

  describe('POST /context/citation', () => {
    it('passes the body a tool call carries', async () => {
      expect(
        (
          await post('/context/citation', {
            applied: [3, 7],
            noise: [1],
            wrong: [{ ordinal: 5, reason: 'moved' }],
          })
        ).status
      ).toBe(200);
      expect((await post('/context/citation', { applied: [] })).status).toBe(
        200
      );
    });

    it.each([
      ['no applied', {}],
      ['applied as text', { applied: '3,7' }],
      [
        'a wrong flag with no number',
        { applied: [], wrong: [{ reason: 'x' }] },
      ],
    ])('refuses %s', async (_name, body) => {
      expectRefused(await post('/context/citation', body));
    });
  });

  describe('POST /get-knowledge (behind the secret)', () => {
    it('passes the body harbor_get_knowledge sends', async () => {
      expect(
        (
          await post('/get-knowledge', {
            workspaceId: 'ws_1',
            agentId: 'agent_1',
            userId: 'user_1',
            taskContext: 'fix the dialog border',
            spaceId: 'clx0123456789abcdefghijkl',
            originUrl: 'https://github.com/acme/shop.git',
            howTo: 'Release the Mac app',
          })
        ).status
      ).toBe(200);
      expect((await post('/get-knowledge', {})).status).toBe(200);
    });

    it.each([
      ['a numeric taskContext', { taskContext: 5 }],
      ['an oversized spaceId', { spaceId: 's'.repeat(101) }],
    ])('refuses %s', async (_name, body) => {
      expectRefused(await post('/get-knowledge', body));
    });

    it('still answers 401 before the schema without the secret', async () => {
      const res = await request(await serve(buildApp()))
        .post('/v1/mcp-proxy/get-knowledge')
        .send({ taskContext: 5 });
      expect(res.status).toBe(401);
    });
  });

  describe('DELETE /setup/token', () => {
    it('passes no body and an empty one, and refuses a field', async () => {
      const app = await serve(buildApp());
      expect(
        (await request(app).delete('/v1/mcp-proxy/setup/token')).status
      ).toBe(200);
      expect(
        (await request(app).delete('/v1/mcp-proxy/setup/token').send({})).status
      ).toBe(200);
      expectRefused(
        await request(app)
          .delete('/v1/mcp-proxy/setup/token')
          .send({ tokenId: 'someone-elses' })
      );
    });
  });
});
