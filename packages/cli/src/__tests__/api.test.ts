import { describe, expect, it } from 'vitest';

import {
  apiRequest,
  ApiError,
  createRepoBinding,
  describeRetryAfter,
  fetchLoopMetrics,
  importRepoRules,
  listSpaces,
  listRepoBindings,
  listWorkspaces,
  mintMcpToken,
} from '../api.js';
import { backendProviderEnum } from './helpers/backend-enum.js';

const API = 'http://localhost:8100/v1';

/** Await a call that must reject, and hand back the `ApiError` it threw. */
async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    return err as ApiError;
  }
  throw new Error('expected this request to fail, and it did not');
}

/** A fetch that answers once with `body`, and records what it was asked. */
function fakeFetch(
  body: unknown,
  init: { status?: number; text?: string } = {}
): typeof fetch & { calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string | URL | Request, requestInit?: RequestInit) => {
    calls.push({ url: String(url), init: requestInit ?? {} });
    const text = init.text ?? JSON.stringify(body);
    return new Response(text, {
      status: init.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch & { calls: typeof calls };
  impl.calls = calls;
  return impl;
}

describe('listWorkspaces: the shape that broke the first live login', () => {
  it('reads the BARE array that controllers/workspace.ts actually returns', async () => {
    const fetchImpl = fakeFetch([
      { id: 'ws_1', name: 'harbor' },
      { id: 'ws_2', name: 'Second' },
    ]);
    const result = await listWorkspaces(API, 'runner-token', fetchImpl);
    expect(result).toEqual([
      { id: 'ws_1', name: 'harbor' },
      { id: 'ws_2', name: 'Second' },
    ]);
    expect(fetchImpl.calls[0]?.url).toBe(`${API}/workspaces`);
  });

  it('still reads an enveloped body, so the two conventions cost nothing', async () => {
    const fetchImpl = fakeFetch({ success: true, data: [{ id: 'ws_1', name: 'harbor' }] });
    await expect(listWorkspaces(API, 'runner-token', fetchImpl)).resolves.toEqual([
      { id: 'ws_1', name: 'harbor' },
    ]);
  });

  it('falls back to the id when a row carries no name', async () => {
    const fetchImpl = fakeFetch([{ id: 'ws_1' }]);
    await expect(listWorkspaces(API, 't', fetchImpl)).resolves.toEqual([
      { id: 'ws_1', name: 'ws_1' },
    ]);
  });

  it('drops rows with no id rather than inventing one', async () => {
    const fetchImpl = fakeFetch([{ name: 'no id' }, null, 'nonsense', { id: 'ws_1' }]);
    await expect(listWorkspaces(API, 't', fetchImpl)).resolves.toEqual([
      { id: 'ws_1', name: 'ws_1' },
    ]);
  });

  it('names the failure when the body is not a list at all', async () => {
    const fetchImpl = fakeFetch({ success: true, data: { id: 'ws_1' } });
    await expect(listWorkspaces(API, 't', fetchImpl)).rejects.toThrow(/not a list/i);
  });

  it('classifies a dead token as unauthorized, not as a shape problem', async () => {
    const fetchImpl = fakeFetch(null, { status: 401, text: '{"error":"expired"}' });
    await expect(listWorkspaces(API, 't', fetchImpl)).rejects.toMatchObject({
      kind: 'unauthorized',
      message: 'expired',
    });
  });
});

describe('listSpaces: the second bare-body endpoint', () => {
  it('reads the bare array from the Spaces list', async () => {
    const fetchImpl = fakeFetch([{ id: 'p_1', name: 'Brain' }]);
    await expect(listSpaces(API, 't', 'ws_1', fetchImpl)).resolves.toEqual([
      { id: 'p_1', name: 'Brain' },
    ]);
    expect(fetchImpl.calls[0]?.url).toBe(`${API}/workspaces/ws_1/spaces`);
  });

  it('reads an enveloped array too', async () => {
    const fetchImpl = fakeFetch({ success: true, data: [{ id: 'p_1', name: 'Brain' }] });
    await expect(listSpaces(API, 't', 'ws_1', fetchImpl)).resolves.toEqual([
      { id: 'p_1', name: 'Brain' },
    ]);
  });
});

describe('the enveloped endpoints stay enveloped', () => {
  // The server reads a file's first 48 rules and returns how many it left;
  // dropped here, the CLI would say nothing about a big AGENTS.md's tail.
  it('importRepoRules keeps the rules a file had past the server ceiling', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: {
        files: [
          {
            path: 'AGENTS.md',
            status: 'imported',
            proposed: 41,
            alreadyKnown: 2,
            dismissedBefore: 0,
            failed: 0,
            rulesRead: 48,
            rulesNotRead: 69,
          },
          { path: 'CLAUDE.md', status: 'imported', proposed: 3, alreadyKnown: 0, dismissedBefore: 0, failed: 0 },
        ],
      },
    });
    const result = await importRepoRules(API, 't', 'ws_1', 'rb_1', [], fetchImpl);
    expect(result.files).toEqual([
      {
        path: 'AGENTS.md',
        status: 'imported',
        proposed: 41,
        added: 0,
        alreadyKnown: 2,
        dismissedBefore: 0,
        failed: 0,
        rulesRead: 48,
        rulesNotRead: 69,
      },
      // An older server, or a file read whole: nothing past the ceiling.
      {
        path: 'CLAUDE.md',
        status: 'imported',
        proposed: 3,
        added: 0,
        alreadyKnown: 0,
        dismissedBefore: 0,
        failed: 0,
        rulesRead: 0,
        rulesNotRead: 0,
      },
    ]);
  });

  it('mintMcpToken reads `data.token` and does not mistake the envelope for the payload', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: { token: 'mcp-jwt', expiresIn: '365d', connectionId: 'conn_1' },
    });
    await expect(mintMcpToken(API, 't', 'ws_1', 'cli', fetchImpl)).resolves.toEqual({
      token: 'mcp-jwt',
      expiresIn: '365d',
      connectionId: 'conn_1',
    });
    const call = fetchImpl.calls[0]!;
    expect(call.url).toBe(`${API}/workspaces/ws_1/context/setup/token`);
    expect(JSON.parse(String(call.init.body))).toEqual({ provider: 'cli' });
  });

  it.each([['claude_code'], ['codex']])(
    'sends %s to the wire as-is, and it is a value the backend accepts',
    async (provider) => {
      const values = backendProviderEnum();
      expect(values.length).toBeGreaterThan(0);
      const fetchImpl = fakeFetch({ success: true, data: { token: 't' } });
      await mintMcpToken(API, 't', 'ws_1', provider, fetchImpl);
      const sent = JSON.parse(String(fetchImpl.calls[0]!.init.body)) as {
        provider: string;
      };
      expect(sent.provider).toBe(provider);
      expect(values).toContain(sent.provider);
    }
  );

  it('surfaces the field-level reason a 400 carries, not just "Validation failed"', async () => {
    const fetchImpl = fakeFetch(null, {
      status: 400,
      text: JSON.stringify({
        status: 'fail',
        message: 'Validation failed',
        details: {
          errors: [{ field: 'provider', message: 'Invalid enum value', code: 'invalid_enum_value' }],
        },
      }),
    });
    const err = await failure(mintMcpToken(API, 't', 'ws_1', 'cli', fetchImpl));
    expect(err.message).toBe('Validation failed: provider: Invalid enum value');
  });

  it('mints as "other" when an older server does not know the agent yet', async () => {
    // `harbor update` runs the new CLI's init against the server still running the
    // last version, which answers 400 on a newly added agent's label.
    const sent: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const { provider } = JSON.parse(String(init?.body)) as { provider: string };
      sent.push(provider);
      if (provider === 'antigravity') {
        return new Response(
          JSON.stringify({
            status: 'fail',
            message: 'Validation failed',
            details: { errors: [{ field: 'provider', message: 'Invalid option', code: 'invalid_value' }] },
          }),
          { status: 400 }
        );
      }
      return new Response(JSON.stringify({ success: true, data: { token: 'mcp-jwt', connectionId: 'conn_2' } }), {
        status: 200,
      });
    }) as typeof fetch;
    await expect(mintMcpToken(API, 't', 'ws_1', 'antigravity', fetchImpl)).resolves.toMatchObject({
      token: 'mcp-jwt',
      connectionId: 'conn_2',
    });
    expect(sent).toEqual(['antigravity', 'other']);
  });

  it('does not retry a 400 that is not about the agent label', async () => {
    const fetchImpl = fakeFetch(null, {
      status: 400,
      text: JSON.stringify({ status: 'fail', message: 'Workspace is archived' }),
    });
    const err = await failure(mintMcpToken(API, 't', 'ws_1', 'antigravity', fetchImpl));
    expect(err.message).toBe('Workspace is archived');
    expect(fetchImpl.calls).toHaveLength(1);
  });

  it('mintMcpToken says so when the mint returns no token', async () => {
    const fetchImpl = fakeFetch({ success: true, data: { expiresIn: '365d' } });
    await expect(mintMcpToken(API, 't', 'ws_1', 'cli', fetchImpl)).rejects.toThrow(
      /no token/i
    );
  });

  it('listRepoBindings lifts the nested Space name', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: [
        {
          id: 'rb_1',
          originUrl: 'https://github.com/acme/acme-api',
          displayName: null,
          spaceId: 'p_1',
          space: { name: 'Brain' },
        },
      ],
    });
    await expect(listRepoBindings(API, 't', 'ws_1', fetchImpl)).resolves.toEqual([
      {
        id: 'rb_1',
        originUrl: 'https://github.com/acme/acme-api',
        displayName: null,
        spaceId: 'p_1',
        spaceName: 'Brain',
      },
    ]);
  });

  it('listRepoBindings reads a server from before 0.7.0, which says projectId and project', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: [
        {
          id: 'rb_1',
          originUrl: 'https://github.com/acme/acme-api',
          displayName: null,
          projectId: 'p_1',
          project: { name: 'Brain' },
        },
      ],
    });
    const [binding] = await listRepoBindings(API, 't', 'ws_1', fetchImpl);
    expect(binding).toMatchObject({ spaceId: 'p_1', spaceName: 'Brain' });
    expect(binding).not.toHaveProperty('projectId');
  });

  it('createRepoBinding sends the Space as spaceId', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: { id: 'rb_1', originUrl: 'https://github.com/acme/acme-api', spaceId: 'p_1' },
    });
    const binding = await createRepoBinding(
      API,
      't',
      'ws_1',
      { originUrl: 'https://github.com/acme/acme-api', spaceId: 'p_1' },
      fetchImpl
    );
    expect(JSON.parse(String(fetchImpl.calls[0]?.init.body))).toEqual({
      originUrl: 'https://github.com/acme/acme-api',
      spaceId: 'p_1',
    });
    expect(binding.spaceId).toBe('p_1');
  });

  it('createRepoBinding posts the origin and reads the 201 envelope', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: { id: 'rb_1', originUrl: 'https://github.com/acme/acme-api' },
    });
    const binding = await createRepoBinding(
      API,
      't',
      'ws_1',
      { originUrl: 'https://github.com/acme/acme-api' },
      fetchImpl
    );
    expect(binding.originUrl).toBe('https://github.com/acme/acme-api');
    expect(fetchImpl.calls[0]?.init.method).toBe('POST');
  });

  it('fetchLoopMetrics reads the envelope the loop block renders from', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: {
        windowDays: 7,
        spaceId: null,
        recall: { sessions: 144, served: 143 },
        fit: { servedAtoms: 400, citedAtoms: 210, bundles: 143, avgBundle: 2.8 },
        attribution: { recalls: 144, keyed: 144 },
        contributed: { total: 9, approved: 4, pending: 5 },
      },
    });
    const metrics = await fetchLoopMetrics(API, 'mcp-bearer', undefined, fetchImpl);
    expect(metrics.recall).toEqual({ sessions: 144, served: 143 });
  });

  it('fetchLoopMetrics reads the Space from a server before 0.7.0, which says projectId', async () => {
    const fetchImpl = fakeFetch({
      success: true,
      data: {
        windowDays: 7,
        projectId: 'p_1',
        recall: { sessions: 1, served: 1 },
        fit: { servedAtoms: 1, citedAtoms: 1, bundles: 1, avgBundle: 1 },
        attribution: { recalls: 1, keyed: 1 },
        contributed: { total: 0, approved: 0, pending: 0 },
      },
    });
    const metrics = await fetchLoopMetrics(API, 'mcp-bearer', undefined, fetchImpl);
    expect(metrics.spaceId).toBe('p_1');
  });

  describe('a version skew is named, not swallowed', () => {
    it('refuses a body whose blocks are missing, naming the first one', async () => {
      const fetchImpl = fakeFetch({
        success: true,
        data: { windowDays: 7, spaceId: null },
      });
      await expect(
        fetchLoopMetrics(API, 'mcp-bearer', undefined, fetchImpl)
      ).rejects.toThrow(/recall is missing/);
    });

    it('refuses a body whose FIELDS were renamed: the shape that printed NaN%', async () => {
      const fetchImpl = fakeFetch({
        success: true,
        data: {
          windowDays: 7,
          spaceId: null,
          recall: { sessions: 12, served: 9 },
          fit: { served: 100, cited: 90 },
          attribution: { recalls: 12, keyed: 12 },
          contributed: { total: 1, approved: 1, pending: 0 },
        },
      });
      await expect(
        fetchLoopMetrics(API, 'mcp-bearer', undefined, fetchImpl)
      ).rejects.toThrow(/fit\.servedAtoms is missing/);
    });

    it('classifies the refusal as `shape`, so doctor can tell a version skew from a failed request', async () => {
      const fetchImpl = fakeFetch({ success: true, data: { windowDays: 7 } });
      const err = await fetchLoopMetrics(API, 'mcp-bearer', undefined, fetchImpl).catch(
        (e: unknown) => e
      );
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).kind).toBe('shape');
    });

    it('keeps the OPTIONAL blocks tolerant: a malformed one reads as not-measured', async () => {
      // `corpus` / `spend` are optional on the wire so a CLI ahead of its
      // backend prints *not measured* rather than a fabricated 0. A malformed
      // one must degrade to that same reading, never take the report down.
      const fetchImpl = fakeFetch({
        success: true,
        data: {
          windowDays: 7,
          spaceId: null,
          recall: { sessions: 1, served: 1 },
          fit: { servedAtoms: 2, citedAtoms: 1, avgBundle: null },
          attribution: { recalls: 1, keyed: 1 },
          contributed: { total: 0, approved: 0, pending: 0 },
          corpus: { admitted: 'five', retired: 2, liveAtoms: 118 },
          spend: 'not-an-object',
        },
      });
      const metrics = await fetchLoopMetrics(API, 'mcp-bearer', undefined, fetchImpl);
      expect(metrics.corpus).toBeUndefined();
      expect(metrics.spend).toBeUndefined();
      expect(metrics.recall.sessions).toBe(1);
    });

    describe('byTransport', () => {
      const body = (byTransport: unknown) => ({
        success: true,
        data: {
          windowDays: 7,
          spaceId: null,
          recall: { sessions: 1, served: 1 },
          fit: { servedAtoms: 2, citedAtoms: 1, avgBundle: null },
          attribution: { recalls: 3, keyed: 3 },
          contributed: { total: 0, approved: 0, pending: 0 },
          byTransport,
        },
      });

      it('reads the service’s own slice shape, arms and all', async () => {
        const metrics = await fetchLoopMetrics(
          API,
          'mcp-bearer',
          undefined,
          fakeFetch(
            body([
              {
                transport: 'cli',
                label: 'CLI',
                attribution: { recalls: 3, keyed: 3 },
                clients: [{ surface: 'cli-hook' }, { surface: 'claude-code' }],
              },
            ])
          )
        );
        expect(metrics.byTransport).toEqual([
          {
            transport: 'cli',
            label: 'CLI',
            recalls: 3,
            keyed: 3,
            clients: ['cli-hook', 'claude-code'],
          },
        ]);
      });

      it('drops the WHOLE block when one row is unreadable', async () => {
        const metrics = await fetchLoopMetrics(
          API,
          'mcp-bearer',
          undefined,
          fakeFetch(
            body([
              {
                transport: 'cli',
                label: 'CLI',
                attribution: { recalls: 3, keyed: 3 },
                clients: [],
              },
              { transport: 'mcp', label: 'MCP' },
            ])
          )
        );
        expect(metrics.byTransport).toBeUndefined();
      });

      it('reads a backend older than the axis as not-measured', async () => {
        const metrics = await fetchLoopMetrics(
          API,
          'mcp-bearer',
          undefined,
          fakeFetch(body(undefined))
        );
        expect(metrics.byTransport).toBeUndefined();
      });

      it('keeps an EMPTY window distinct from an absent block', async () => {
        // `[]` is "no recalls to place", `undefined` is "this backend cannot
        // say". Collapsing them would print one sentence for two facts.
        const metrics = await fetchLoopMetrics(
          API,
          'mcp-bearer',
          undefined,
          fakeFetch(body([]))
        );
        expect(metrics.byTransport).toEqual([]);
      });
    });
  });
});

describe('a 429 says how long', () => {
  const rateLimited = (headers: Record<string, string>): typeof fetch =>
    (async () =>
      new Response(JSON.stringify({ message: 'Too many login attempts, please try again later' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', ...headers },
      })) as unknown as typeof fetch;

  it('reads Retry-After as delta-seconds and rounds up to whole minutes', async () => {
    const err = await failure(
      apiRequest(API, { fetchImpl: rateLimited({ 'Retry-After': '640' }) })
    );
    expect(err.kind).toBe('rate_limited');
    expect(err.message).toBe(
      'Too many login attempts, please try again later: try again in about 11 minutes.'
    );
  });

  it('falls back to RateLimit-Reset when there is no Retry-After', async () => {
    const err = await failure(
      apiRequest(API, { fetchImpl: rateLimited({ 'RateLimit-Reset': '30' }) })
    );
    expect(err.message).toContain('about a minute');
  });

  it('says nothing rather than inventing a wait when the server sends neither header', async () => {
    const err = await failure(apiRequest(API, { fetchImpl: rateLimited({}) }));
    expect(err.kind).toBe('rate_limited');
    expect(err.message).toBe('Too many login attempts, please try again later');
  });

  it('handles an HTTP-date Retry-After', () => {
    const now = Date.parse('2026-08-09T17:30:00Z');
    const headers = new Headers({ 'Retry-After': 'Sun, 09 Aug 2026 17:35:00 GMT' });
    expect(describeRetryAfter(headers, now)).toBe(': try again in about 5 minutes.');
  });

  it('says nothing for a window that has already passed', () => {
    expect(describeRetryAfter(new Headers({ 'Retry-After': '0' }))).toBe('');
    expect(describeRetryAfter(new Headers({ 'Retry-After': '-30' }))).toBe('');
  });
});

describe('apiRequest: a wait that runs out', () => {
  it('says the server did not answer in time, and carries TIMEOUT for the caller', async () => {
    // Never settles until aborted, the way a server still working looks.
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')));
      })) as typeof fetch;

    await expect(
      apiRequest(`${API}/slow`, { timeoutMs: 20, fetchImpl: hanging })
    ).rejects.toMatchObject({
      kind: 'network',
      message: `${API}/slow did not answer within 1 s`,
      body: { code: 'TIMEOUT' },
    });
  });

  it('still says it could not reach a server that refused the connection', async () => {
    const refused = (() => Promise.reject(new Error('ECONNREFUSED'))) as typeof fetch;
    await expect(apiRequest(`${API}/down`, { fetchImpl: refused })).rejects.toMatchObject({
      kind: 'network',
      message: `Could not reach ${API}/down: ECONNREFUSED`,
      body: null,
    });
  });
});

describe('apiRequest: a caller that stops waiting', () => {
  it('drops the request when the signal fires, so the process can end', async () => {
    const stop = new AbortController();
    // A server that never answers: only the abort ends the request.
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;
    const started = Date.now();
    const asked = apiRequest(`${API}/slow`, { fetchImpl: hanging, timeoutMs: 5000, signal: stop.signal });
    setTimeout(() => stop.abort(), 20);
    await expect(asked).rejects.toMatchObject({ kind: 'network', body: { code: 'ABORTED' } });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
