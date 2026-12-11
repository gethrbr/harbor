import type { IncomingHttpHeaders } from 'node:http';
import type express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { LOCAL_LISTEN_HOST, localEditionGuard } from '../../lib/local-edition.js';
import { bearerCredential, readApiKey } from '../../auth/credential-header.js';

interface GuardOutcome {
  passed: boolean;
  status?: number;
  body?: { error: string };
}

function runGuard(headers: IncomingHttpHeaders): GuardOutcome {
  const outcome: GuardOutcome = { passed: false };
  const res = {
    status(code: number) {
      outcome.status = code;
      return this;
    },
    json(body: { error: string }) {
      outcome.body = body;
      return this;
    },
  };
  const next = vi.fn(() => {
    outcome.passed = true;
  });
  localEditionGuard({ headers } as express.Request, res as unknown as express.Response, next);
  return outcome;
}

describe('localEditionGuard', () => {
  it('listens on loopback only', () => {
    expect(LOCAL_LISTEN_HOST).toBe('127.0.0.1');
  });

  it.each(['127.0.0.1:4100', 'localhost', 'LOCALHOST:3000', '[::1]:4100', 'app.localhost'])(
    'lets an agent in on host %s',
    (host) => {
      expect(runGuard({ host })).toEqual({ passed: true });
    },
  );

  it.each([undefined, '', 'evil.example:4100', '[::1', '10.0.0.5'])(
    'refuses a request naming host %s',
    (host) => {
      const out = runGuard({ host });

      expect(out.passed).toBe(false);
      expect(out.status).toBe(403);
      expect(out.body?.error).toContain('answers only on localhost or 127.0.0.1');
    },
  );

  it('refuses a web page (any Origin) even on a loopback host', () => {
    const out = runGuard({ host: '127.0.0.1:4100', origin: 'http://127.0.0.1:4100' });

    expect(out.passed).toBe(false);
    expect(out.status).toBe(403);
    expect(out.body?.error).toBe(
      'A web page may not call the local Harbor MCP server. Agents call it without an Origin.',
    );
  });
});

describe('credential headers', () => {
  it('an Authorization header wins over X-API-Key', () => {
    const headers = { authorization: 'Bearer from-auth', 'x-api-key': 'from-key' };

    expect(readApiKey(headers)).toBeUndefined();
    expect(bearerCredential(headers)).toBe('Bearer from-auth');
  });

  it('uses a trimmed X-API-Key as the bearer', () => {
    const headers = { 'x-api-key': '  hk_123  ' };

    expect(readApiKey(headers)).toBe('hk_123');
    expect(bearerCredential(headers)).toBe('Bearer hk_123');
  });

  it('ignores a blank or repeated key', () => {
    expect(bearerCredential({ 'x-api-key': '   ' })).toBeUndefined();
    expect(readApiKey({ 'x-api-key': ['a', 'b'] } as unknown as IncomingHttpHeaders)).toBeUndefined();
    expect(bearerCredential({})).toBeUndefined();
  });
});
