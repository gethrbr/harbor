/**
 * The JSON body caps: every route keeps 10,000 entries and 5 MB, except the
 * knowledge snapshot, which carries every rule on a Mac. Its bigger cap is
 * still counted, and a body wrong in every field stays affordable to refuse.
 */
import express, { type Express } from 'express';
import request from 'supertest';

import { knowledgeSnapshotSchema } from '@/knowledge/contract';
import {
  jsonLimitsFor,
  MAX_JSON_ENTRIES,
  ROUTE_JSON_LIMITS,
} from '@/lib/utils/json-entry-limit';
import { setupBodyParsing } from '@/lib/utils/middleware';
import { errorHandler } from '@/middleware/error-handler';

import { fixtureSnapshot } from '../knowledge/helpers';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

const SNAPSHOT = 'POST /v1/knowledge/snapshot';

function app(): Express {
  const server = express();
  setupBodyParsing(server);
  server.post('/v1/knowledge/snapshot', (req, res) => {
    res.json({ items: (req.body as { items: unknown[] }).items.length });
  });
  server.post('/v1/other', (_req, res) => {
    res.json({ ok: true });
  });
  server.use(errorHandler);
  return server;
}

/** A real-looking snapshot with `count` rules. */
function bigSnapshot(count: number): object {
  const base = fixtureSnapshot('multi');
  const template = base.items[0]!;
  const items = Array.from({ length: count }, (_, i) => ({
    ...template,
    id: `${i}`.padStart(40, '0'),
    text: `Rule number ${i} about something`,
    source: { ...template.source, line: i + 1 },
  }));
  return { ...base, items };
}

describe('JSON body caps', () => {
  it('keeps the default for every other route', () => {
    expect(jsonLimitsFor('POST', '/v1/other')).toEqual({
      bytes: '5mb',
      entries: MAX_JSON_ENTRIES,
    });
    expect(jsonLimitsFor('GET', '/v1/knowledge/snapshot').entries).toBe(
      MAX_JSON_ENTRIES
    );
  });

  it('takes a snapshot of 5,000 rules, far past the default entry cap', async () => {
    const res = await request(await serve(app()))
      .post('/v1/knowledge/snapshot')
      .send(bigSnapshot(5000));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: 5000 });
  });

  it('still refuses the same body on any other route', async () => {
    const res = await request(await serve(app()))
      .post('/v1/other')
      .send(bigSnapshot(5000));
    expect(res.status).toBe(413);
  });

  it('still counts the snapshot route', async () => {
    const cap = ROUTE_JSON_LIMITS.get(SNAPSHOT)!.entries;
    const body = JSON.stringify({
      items: Array.from({ length: cap + 1 }, () => 0),
    });
    const res = await request(await serve(app()))
      .post('/v1/knowledge/snapshot')
      .set('Content-Type', 'application/json')
      .send(body);
    expect(res.status).toBe(413);
  });

  /** A snapshot of about `mb` megabytes in few entries: long file texts, as memory notes make. */
  function heavySnapshot(mb: number): object {
    const base = fixtureSnapshot('multi');
    const text = 'x'.repeat(1024 * 1024);
    const files = Array.from({ length: mb }, (_, i) => ({
      path: `/Users/dev/notes/${i}.md`,
      text,
    }));
    return { ...base, files };
  }

  it('takes a 6 MB snapshot, as a real Mac with memory notes sends', async () => {
    const res = await request(await serve(app()))
      .post('/v1/knowledge/snapshot')
      .send(heavySnapshot(6));
    expect(res.status).toBe(200);
  });

  it('refuses a snapshot past 25 MB in plain words', async () => {
    const res = await request(await serve(app()))
      .post('/v1/knowledge/snapshot')
      .send(heavySnapshot(26));
    expect(res.status).toBe(413);
    expect((res.body as { message: string }).message).toMatch(
      /^This scan is too big to send \(26 MB, the limit is 25 MB\)\.$/
    );
  });

  it('still refuses any other route past 5 MB, in plain words', async () => {
    const res = await request(await serve(app()))
      .post('/v1/other')
      .send(heavySnapshot(6));
    expect(res.status).toBe(413);
    expect((res.body as { message: string }).message).toMatch(
      /^This request is too big to send \(6\.\d MB, the limit is 5 MB\)\.$/
    );
  });

  it('refuses a snapshot wrong in every field without running out of memory', () => {
    // As close to the cap as a body gets with every entry failing: items of
    // 13 keys (14 entries with the element), each key of the wrong type.
    const cap = ROUTE_JSON_LIMITS.get(SNAPSHOT)!.entries;
    const bad = Object.fromEntries(
      [
        'id',
        'text',
        'source',
        'repoId',
        'loadedBy',
        'heading',
        'writtenAt',
        'a',
        'b',
        'c',
        'd',
        'e',
        'f',
      ].map((k) => [k, 7])
    );
    const items = Array.from({ length: Math.floor(cap / 14) }, () => bad);
    const before = process.memoryUsage().heapUsed;
    const result = knowledgeSnapshotSchema.safeParse({
      ...fixtureSnapshot('solo'),
      items,
    });
    const grownMb = (process.memoryUsage().heapUsed - before) / 1024 / 1024;
    expect(result.success).toBe(false);
    // The backend runs with a 512 MB heap at the least.
    expect(grownMb).toBeLessThan(256);
  });
});
