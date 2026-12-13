/**
 * `POST /v1/workspaces/:workspaceId/context/how-tos`: a person saves a how-to
 * from the app. The body is checked with the agents' ceilings, the Space
 * resolves on the agents' ladder, and the save runs through the agents'
 * `saveHowTo` as a PERSON, with the signed-in person (never a body field) as
 * the author.
 */
import express from 'express';
import request from 'supertest';

import { errorHandler } from '@/middleware/error-handler';
import howToRouter from '@/routes/how-to.routes';
import { HowToRemovedError } from '@/services/how-to.service';
import { loopbackServers } from '../helpers/loopback';

const saveHowTo = jest.fn();
jest.mock('@/services/how-to.service', () => ({
  ...jest.requireActual('@/services/how-to.service'),
  saveHowTo: (...args: unknown[]) => saveHowTo(...args),
}));

const resolveContextScope = jest.fn();
jest.mock('@/services/context-scope-resolver', () => ({
  ...jest.requireActual('@/services/context-scope-resolver'),
  resolveContextScope: (...args: unknown[]) => resolveContextScope(...args),
}));

const serve = loopbackServers();

const WS = 'cmws0000000000000000000001';
const SPACE = 'cmsp0000000000000000000001';
const PATH = `/v1/workspaces/${WS}/context/how-tos`;

const PAGE = {
  title: 'Release the CLI to npm',
  whenToUse: 'When a new CLI version is ready to ship',
  body: '1. Bump the version.\n2. Run npm publish from packages/cli.',
};

function signedIn(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { user?: { id: string } }).user = {
      id: 'user_1',
    };
    next();
  });
  app.use('/v1/workspaces/:workspaceId/context/how-tos', howToRouter);
  app.use(errorHandler);
  return app;
}

beforeEach(() => {
  saveHowTo.mockReset();
  resolveContextScope.mockReset();
  resolveContextScope.mockResolvedValue({
    resolvedSpaceId: SPACE,
    resolutionSource: 'explicit-space',
    resolvedRepoBindingId: null,
  });
  saveHowTo.mockResolvedValue({
    id: 'howto_1',
    title: PAGE.title,
    version: 1,
    created: true,
    unchanged: false,
    live: true,
    heldReason: null,
    liveVersion: 1,
  });
});

describe('POST /how-tos (a person saves a how-to)', () => {
  it('saves it live as the signed-in person, in the Space the ladder names', async () => {
    const res = await request(await serve(signedIn()))
      .post(PATH)
      .send({
        ...PAGE,
        title: `  ${PAGE.title}  `,
        originUrl: 'git@github.com:acme/app.git',
      });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      success: true,
      data: expect.objectContaining({ id: 'howto_1', live: true }),
    });
    expect(resolveContextScope).toHaveBeenCalledWith({
      workspaceId: WS,
      userId: 'user_1',
      spaceId: undefined,
      originUrl: 'git@github.com:acme/app.git',
      access: 'write',
    });
    expect(saveHowTo).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: WS,
      spaceId: SPACE,
      title: PAGE.title,
      whenToUse: PAGE.whenToUse,
      body: PAGE.body,
      author: {
        userId: 'user_1',
        restrictedClient: false,
        sessionId: null,
        kind: 'PERSON',
      },
    });
  });

  it('answers 200 when the save edited a page or changed nothing', async () => {
    saveHowTo.mockResolvedValue({
      id: 'howto_1',
      title: PAGE.title,
      version: 2,
      created: false,
      unchanged: true,
      live: true,
      heldReason: null,
      liveVersion: 2,
    });
    const res = await request(await serve(signedIn()))
      .post(PATH)
      .send({ ...PAGE, spaceId: SPACE });

    expect(res.status).toBe(200);
    expect(res.body.data.unchanged).toBe(true);
    expect(resolveContextScope).toHaveBeenCalledWith(
      expect.objectContaining({ spaceId: SPACE })
    );
  });

  it.each([
    ['a title too short', { ...PAGE, title: 'ab' }],
    ['a when-line too short', { ...PAGE, whenToUse: 'now' }],
    ['steps too short', { ...PAGE, body: 'do it' }],
    ['steps past the ceiling', { ...PAGE, body: 'a'.repeat(8_001) }],
    ['no title', { whenToUse: PAGE.whenToUse, body: PAGE.body }],
  ])('refuses %s before anything is saved', async (_name, body) => {
    const res = await request(await serve(signedIn()))
      .post(PATH)
      .send(body);

    expect(res.status).toBe(400);
    expect(saveHowTo).not.toHaveBeenCalled();
  });

  it('says so in plain words when no Space can be told', async () => {
    resolveContextScope.mockResolvedValue({
      resolvedSpaceId: null,
      resolutionSource: 'none',
      resolvedRepoBindingId: null,
    });
    const res = await request(await serve(signedIn()))
      .post(PATH)
      .send(PAGE);

    expect(res.status).toBe(422);
    expect(res.body.message ?? res.body.error).toMatch(
      /could not tell which Space/
    );
    expect(saveHowTo).not.toHaveBeenCalled();
  });

  it('tells the person, not an agent, when the title was removed', async () => {
    saveHowTo.mockRejectedValue(new HowToRemovedError(PAGE.title));
    const res = await request(await serve(signedIn()))
      .post(PATH)
      .send(PAGE);

    expect(res.status).toBe(409);
    const said = String(res.body.message ?? res.body.error);
    expect(said).toMatch(/Give it another title/);
    expect(said).not.toMatch(/Tell the user/);
  });
});
