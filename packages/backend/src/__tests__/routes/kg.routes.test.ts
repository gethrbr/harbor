/**
 * `/v1/kg/*` checks its path ids and refuses a query string none of its
 * handlers reads. The handlers are stubs.
 */
import express, { type Express, type Request, type Response } from 'express';
import request from 'supertest';

import { loopbackServers } from '../helpers/loopback';

function mockEcho(): jest.Mock {
  return jest.fn(async (req: Request, res: Response) => {
    res.status(200).json({ params: req.params });
  });
}

jest.mock('@/controllers/kg.controller', () => ({
  listKgSpaces: mockEcho(),
  getKgManifest: mockEcho(),
  getKgWorkspaceManifest: mockEcho(),
}));

import { errorHandler } from '@/middleware/error-handler';
import kgRouter from '@/routes/kg.routes';

const serve = loopbackServers();
const CUID = 'clx0123456789abcdefghijkl';
const UUID = '3f2b9c1e-6a7d-4e8f-9b0a-1c2d3e4f5a6b';

function buildApp(): Express {
  const app = express();
  app.use('/v1/kg', kgRouter);
  app.use(errorHandler);
  return app;
}

async function get(path: string): Promise<request.Response> {
  return request(await serve(buildApp())).get(`/v1/kg${path}`);
}

describe('/v1/kg request schemas', () => {
  it.each([
    ['/spaces'],
    ['/projects'],
    [`/spaces/${CUID}/manifest`],
    [`/projects/${UUID}/manifest`],
    [`/workspaces/${CUID}/manifest`],
  ])('passes %s', async (path) => {
    expect((await get(path)).status).toBe(200);
  });

  it.each([
    ['/spaces/not-an-id/manifest', 'params'],
    ['/projects/..%2F..%2Fetc/manifest', 'params'],
    [`/workspaces/${'c'.repeat(3)}/manifest`, 'params'],
    ['/spaces?limit=10', 'query'],
    [`/spaces/${CUID}/manifest?asOf=2026-01-01`, 'query'],
    [`/workspaces/${CUID}/manifest?include=all`, 'query'],
  ])('refuses %s', async (path, type) => {
    const res = await get(path);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      status: 'fail',
      message: 'Validation failed',
      details: { status: 'error', type: `Invalid ${type}` },
    });
  });
});
