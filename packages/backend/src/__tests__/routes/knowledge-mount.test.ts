/**
 * `/v1/knowledge` is mounted in the API router, behind the same sign-in as
 * the other local routes: no session, no answer.
 */
import express from 'express';
import request from 'supertest';

import { errorHandler } from '@/middleware/error-handler';
import { createApiRouter } from '@/routes';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

describe('/v1/knowledge mount', () => {
  it('refuses a request with no sign-in', async () => {
    const app = express();
    app.use(express.json());
    app.use('/v1', createApiRouter());
    app.use(errorHandler);

    const res = await request(await serve(app)).get('/v1/knowledge/findings');

    expect(res.status).toBe(401);
  });
});
