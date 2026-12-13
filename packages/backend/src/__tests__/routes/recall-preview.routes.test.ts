/**
 * `POST /v1/workspaces/:workspaceId/context/recall-preview`: behind the app's
 * sign-in, the body checked before the preview runs, and the signed-in
 * person's id (never a body field) is who the preview is for.
 */
import express from 'express';
import request from 'supertest';

import { errorHandler } from '@/middleware/error-handler';
import { createApiRouter } from '@/routes';
import recallPreviewRouter from '@/routes/recall-preview.routes';
import { loopbackServers } from '../helpers/loopback';

const previewPromptRecall = jest.fn();
jest.mock('@/services/prompt-recall.service', () => ({
  ...jest.requireActual('@/services/prompt-recall.service'),
  previewPromptRecall: (...args: unknown[]) => previewPromptRecall(...args),
}));

/** The last scan, as the knowledge store holds it: one repo with a remote. */
const readSnapshot = jest.fn();
jest.mock('@/knowledge/store', () => ({
  ...jest.requireActual('@/knowledge/store'),
  readSnapshot: (...args: unknown[]) => readSnapshot(...args),
}));

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

const WS = 'cmws0000000000000000000001';
const PATH = `/v1/workspaces/${WS}/context/recall-preview`;

/** The router alone, behind a stand-in for the sign-in that set `req.user`. */
function signedIn(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { user?: { id: string } }).user = {
      id: 'user_1',
    };
    next();
  });
  app.use(
    '/v1/workspaces/:workspaceId/context/recall-preview',
    recallPreviewRouter
  );
  app.use(errorHandler);
  return app;
}

beforeEach(() => {
  previewPromptRecall.mockReset();
  previewPromptRecall.mockResolvedValue({
    rules: [],
    total: 0,
    lowSignal: false,
  });
});

describe('recall-preview route', () => {
  it('refuses a request with no sign-in', async () => {
    const app = express();
    app.use(express.json());
    app.use('/v1', createApiRouter());
    app.use(errorHandler);

    const res = await request(await serve(app))
      .post(PATH)
      .send({ taskContext: 'how do I install packages here' });

    expect(res.status).toBe(401);
    expect(previewPromptRecall).not.toHaveBeenCalled();
  });

  it.each([
    ['no words', {}],
    ['blank words', { taskContext: '   ' }],
    ['words that are not a string', { taskContext: 42 }],
    ['words past the cap', { taskContext: 'a'.repeat(20_001) }],
    [
      'an agent name too long',
      { taskContext: 'use pnpm', agent: 'x'.repeat(33) },
    ],
    [
      'an origin that is not a string',
      { taskContext: 'use pnpm', originUrl: 7 },
    ],
  ])('refuses %s', async (_name, body) => {
    const res = await request(await serve(signedIn()))
      .post(PATH)
      .send(body);
    expect(res.status).toBe(400);
    expect(previewPromptRecall).not.toHaveBeenCalled();
  });

  it('refuses a workspace id that is not one', async () => {
    const res = await request(await serve(signedIn()))
      .post('/v1/workspaces/not%20an%20id/context/recall-preview')
      .send({ taskContext: 'how do I install packages here' });
    expect(res.status).toBe(400);
  });

  it('previews for the signed-in person, whatever the body says', async () => {
    previewPromptRecall.mockResolvedValue({
      rules: [
        {
          id: 'rule_pnpm',
          title: 'Use pnpm',
          text: 'Use pnpm, never npm.',
          kind: 'CONVENTION',
          scope: 'project',
          alwaysOn: false,
        },
      ],
      total: 1,
      lowSignal: false,
    });
    const res = await request(await serve(signedIn()))
      .post(PATH)
      .send({
        taskContext: '  how do I install packages here  ',
        originUrl: 'github.com/acme/shop',
        agent: 'codex',
        userId: 'someone_else',
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: expect.objectContaining({ total: 1 }),
    });
    expect(previewPromptRecall).toHaveBeenCalledWith({
      workspaceId: WS,
      userId: 'user_1',
      taskContext: 'how do I install packages here',
      originUrl: 'github.com/acme/shop',
      agent: 'codex',
    });
  });

  it('finds the folder by its scanned repo when no remote is sent', async () => {
    readSnapshot.mockResolvedValue({
      repos: [
        {
          id: 'repo_a',
          name: 'shop',
          path: '/x/shop',
          origin: 'github.com/acme/shop',
        },
        { id: 'repo_b', name: 'notes', path: '/x/notes', origin: null },
      ],
    });
    const app = await serve(signedIn());
    await request(app).post(PATH).send({
      taskContext: 'how do I install packages here',
      repoId: 'repo_a',
    });
    await request(app).post(PATH).send({
      taskContext: 'how do I install packages here',
      repoId: 'repo_b',
    });
    readSnapshot.mockRejectedValue(new Error('snapshot unreadable'));
    const res = await request(app).post(PATH).send({
      taskContext: 'how do I install packages here',
      repoId: 'repo_a',
    });

    expect(res.status).toBe(200);
    expect(readSnapshot).toHaveBeenCalledWith(WS);
    expect(
      previewPromptRecall.mock.calls.map(
        ([ask]) => (ask as { originUrl?: string }).originUrl
      )
    ).toEqual(['github.com/acme/shop', undefined, undefined]);
  });
});
