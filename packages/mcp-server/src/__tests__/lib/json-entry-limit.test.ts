import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

import {
  countJsonEntries,
  jsonLimitErrorHandler,
  MAX_JSON_ENTRIES,
  refuseOversizedJson,
} from '../../lib/json-entry-limit.js';

/** What `JSON.parse` built: every array element plus every object key. */
function entriesOf(value: unknown): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      count += node.length;
      stack.push(...node);
    } else if (node !== null && typeof node === 'object') {
      const values = Object.values(node);
      count += values.length;
      stack.push(...values);
    }
  }
  return count;
}

const count = (text: string): number =>
  countJsonEntries(Buffer.from(text, 'utf8'), Number.MAX_SAFE_INTEGER);

describe('countJsonEntries', () => {
  it.each([
    ['[]', 0],
    ['{}', 0],
    ['[ \n\t\r ]', 0],
    ['[1,2,3]', 3],
    ['{"a":1,"b":[1,2]}', 4],
    ['[[],[],{}]', 3],
    ['[{"a":{"b":{"c":[]}}}]', 4],
    ['["a,b,c"]', 1],
    ['["[1,2]","{\\"a\\":1}"]', 2],
    ['["\\\\",1]', 2],
    ['["\\"",1]', 2],
    ['["\\\\\\"]",1]', 2],
    ['["é, ü, 😀, 中文", 1]', 2],
    ['{ "a" : 1 , "b" : 2 }', 2],
  ])('%s has %i', (text, expected) => {
    expect(count(text)).toBe(expected);
    expect(count(text)).toBe(entriesOf(JSON.parse(text)));
  });

  it('stops as soon as the count passes the limit', () => {
    const text = `[${new Array(1000).fill(0).join(',')}]`;
    expect(countJsonEntries(Buffer.from(text), 10)).toBe(11);
    expect(countJsonEntries(Buffer.from(text), 1000)).toBe(1000);
  });

  it('matches JSON.parse on 3,000 random documents', () => {
    // mulberry32: seeded, so a failure reproduces.
    let seed = 0x5eed1e55;
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    // Every character that means something to the scanner, inside strings.
    const ALPHABET = [
      'a', ' ', ',', '[', ']', '{', '}', ':', '"', '\\', '\n', '\t',
      '\u0000', ' ', 'é', '中', '😀', '/', 'u', '0',
    ];
    const randomString = (): string =>
      Array.from({ length: Math.floor(random() * 8) }, () => pick(ALPHABET)).join('');
    const randomValue = (depth: number): unknown => {
      const kind = depth > 4 ? Math.floor(random() * 4) : Math.floor(random() * 6);
      if (kind === 0) return pick([0, -1, 1.5, 1e21, -2.5e-7, 42]);
      if (kind === 1) return randomString();
      if (kind === 2) return pick([true, false]);
      if (kind === 3) return null;
      if (kind === 4) {
        return Array.from({ length: Math.floor(random() * 6) }, () => randomValue(depth + 1));
      }
      const object: Record<string, unknown> = {};
      for (let i = Math.floor(random() * 6); i > 0; i--) {
        object[`${randomString()}${i}`] = randomValue(depth + 1);
      }
      return object;
    };

    for (let i = 0; i < 3000; i++) {
      const value = randomValue(0);
      const text = JSON.stringify(value, null, pick([undefined, 2, '\t']));
      expect({ text, entries: count(text) }).toEqual({
        text,
        entries: entriesOf(JSON.parse(text)),
      });
    }
  });
});

describe('the SDK /register handler behind the entry limit', () => {
  let server: Server;
  let url: string;
  const registered: OAuthClientInformationFull[] = [];

  beforeAll(async () => {
    const app = express();
    // The same two lines, in the same order, as index.ts.
    app.use(express.json({ limit: '5mb', verify: refuseOversizedJson }));
    app.use(jsonLimitErrorHandler);
    const registerRouter = clientRegistrationHandler({
      clientsStore: {
        getClient: async () => undefined,
        registerClient: async (client) => {
          const full = { ...client, client_id: 'c1', client_id_issued_at: 0 };
          registered.push(full);
          return full;
        },
      },
      rateLimit: false,
    });
    // The SDK's handler is typed against its own @types/express; index.ts casts
    // its auth router the same way.
    app.use('/register', registerRouter as unknown as express.Router);
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/register`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (body: string, contentType = 'application/json'): Promise<Response> =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': contentType }, body });

  it('still registers a normal client', async () => {
    const response = await post(
      JSON.stringify({ redirect_uris: ['https://app.example/auth_callback'], client_name: 'Example' }),
    );
    expect(response.status).toBe(201);
    expect(registered).toHaveLength(1);
  });

  it('refuses the 5 MB body that made 3 GB of zod issues, before the parse', async () => {
    const attack = `{"redirect_uris":[${new Array(2_621_000).fill(0).join(',')}]}`;
    expect(attack.length).toBeLessThan(5 * 1024 * 1024);

    const response = await post(attack);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: expect.stringContaining('more than 10,000 list items and keys'),
    });
    expect(registered).toHaveLength(1);
  });

  it('parses a body of exactly MAX_JSON_ENTRIES entries, and refuses one more', async () => {
    const withEntries = (n: number): string =>
      `{"redirect_uris":[${new Array(n - 1).fill('"https://a.example/cb"').join(',')}]}`;

    expect((await post(withEntries(MAX_JSON_ENTRIES))).status).toBe(201);
    expect((await post(withEntries(MAX_JSON_ENTRIES + 1))).status).toBe(413);
  });

  it('refuses JSON that is not UTF-8 with a 415', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-16le' },
      body: Buffer.from('{"redirect_uris":[]}', 'utf16le'),
    });
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: expect.stringContaining('Send JSON as UTF-8') });
  });
});
