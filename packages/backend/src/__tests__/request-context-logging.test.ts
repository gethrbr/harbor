import { Writable } from 'node:stream';

import express from 'express';
import request from 'supertest';
import winston from 'winston';

import logger from '../lib/utils/logger';
import {
  getRequestContext,
  requestContextMiddleware,
} from '../lib/utils/request-context';
import { loopbackServers } from './helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

/**
 * Captures everything the logger emits by attaching a throwaway transport.
 * The logger-level format (context stamping + redaction) has already run by
 * the time a transport sees the record, so these assertions exercise the real
 * chain rather than the format in isolation.
 */
function captureLogs(): {
  records: Record<string, unknown>[];
  detach: () => void;
} {
  const records: Record<string, unknown>[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of String(chunk).split('\n')) {
        if (line.trim())
          records.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });
  const transport = new winston.transports.Stream({
    stream: sink,
    format: winston.format.json(),
  });
  logger.add(transport);
  return { records, detach: () => logger.remove(transport) };
}

describe('request context logging', () => {
  it('stamps ip and requestId on a log call that passes neither', async () => {
    const { records, detach } = captureLogs();
    const app = express();
    app.set('trust proxy', 1);
    app.use((req, _res, next) => {
      req.headers['x-request-id'] = 'req-abc';
      next();
    });
    app.use(requestContextMiddleware);
    app.get('/thing', (_req, res) => {
      logger.info('Issue created', { issueId: 'iss_123' });
      res.json({ ok: true });
    });

    await request(await serve(app))
      .get('/thing')
      .set('X-Forwarded-For', '203.0.113.9')
      .expect(200);
    detach();

    const line = records.find((r) => r.message === 'Issue created');
    expect(line).toBeDefined();
    expect(line?.ip).toBe('203.0.113.9');
    expect(line?.requestId).toBe('req-abc');
    expect(line?.issueId).toBe('iss_123');
  });

  it('survives an await: context is not lost across async boundaries', async () => {
    const { records, detach } = captureLogs();
    const app = express();
    app.set('trust proxy', 1);
    app.use(requestContextMiddleware);
    app.get('/async', async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      logger.info('after await');
      res.json({ ok: true });
    });

    await request(await serve(app))
      .get('/async')
      .set('X-Forwarded-For', '198.51.100.4')
      .expect(200);
    detach();

    expect(records.find((r) => r.message === 'after await')?.ip).toBe(
      '198.51.100.4'
    );
  });

  it('does not overwrite an ip the call site passed explicitly', async () => {
    const { records, detach } = captureLogs();
    const app = express();
    app.set('trust proxy', 1);
    app.use(requestContextMiddleware);
    app.get('/explicit', (_req, res) => {
      logger.warn('Suspicious', { ip: '10.0.0.1' });
      res.json({ ok: true });
    });

    await request(await serve(app))
      .get('/explicit')
      .set('X-Forwarded-For', '203.0.113.9')
      .expect(200);
    detach();

    expect(records.find((r) => r.message === 'Suspicious')?.ip).toBe(
      '10.0.0.1'
    );
  });

  it('leaves non-request logs alone (no context outside a request)', () => {
    const { records, detach } = captureLogs();
    expect(getRequestContext()).toBeUndefined();
    logger.info('startup');
    detach();

    const line = records.find((r) => r.message === 'startup');
    expect(line).toBeDefined();
    expect(line?.ip).toBeUndefined();
    expect(line?.requestId).toBeUndefined();
  });
});
