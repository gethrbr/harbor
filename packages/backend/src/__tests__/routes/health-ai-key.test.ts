/**
 * The local edition's `/health` says whether Harbor's own
 * model checks have a key, so `harbor doctor` can say who does them. A hosted
 * server says nothing about its keys on a public probe.
 */
jest.mock('@/lib/utils/db', () => ({ prisma: {} }));

import express from 'express';
import request from 'supertest';
import { isProviderAvailable } from '@harbor/ai';

import healthRouter from '@/routes/health';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

const app = express().use('/health', healthRouter);
const keyed = isProviderAvailable as jest.Mock;
const edition = process.env.HARBOR_EDITION;

afterEach(() => {
  keyed.mockReturnValue(true);
  if (edition === undefined) delete process.env.HARBOR_EDITION;
  else process.env.HARBOR_EDITION = edition;
});

describe('GET /health', () => {
  it.each([
    ['none', () => false],
    ['all', () => true],
    ['some', (provider: string) => provider === 'anthropic'],
  ] as const)(
    'reports aiKey %s on the local edition',
    async (expected, impl) => {
      process.env.HARBOR_EDITION = 'local';
      keyed.mockImplementation(impl);
      const res = await request(await serve(app)).get('/health');
      expect(res.body).toMatchObject({ status: 'healthy', aiKey: expected });
    }
  );

  it.each([false, true])(
    'says guardrail drafting is %s on the local edition, by the draft model key',
    async (expected: boolean) => {
      process.env.HARBOR_EDITION = 'local';
      keyed.mockImplementation((): boolean => expected);
      const res = await request(await serve(app)).get('/health');
      expect(res.body.guardrailDrafts).toBe(expected);
    }
  );
});
