import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import {
  reportCitation,
  APPLIED_ARG_DESCRIPTION,
  NOISE_ARG_DESCRIPTION,
  WRONG_ARG_DESCRIPTION,
} from '../../lib/citation.js';
import { mockFetch, setEnv, PROXY_ENV, type MockFetch } from '../harness.js';
import { createTestContext } from '../helpers.js';

const warn = vi.fn();
vi.mock('../../lib/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: (...args: unknown[]) => warn(...args), debug: vi.fn() },
}));

/** Let the fire-and-forget promise settle. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('reportCitation', () => {
  let fetchMock: MockFetch;
  let restoreEnv: () => void;

  beforeEach(() => {
    warn.mockClear();
    restoreEnv = setEnv(PROXY_ENV);
    fetchMock = mockFetch({ json: { ok: true } });
  });

  afterEach(() => {
    fetchMock.restore();
    restoreEnv();
  });

  const ctx = (overrides: Record<string, unknown> = {}) =>
    createTestContext({ rawToken: 'raw.jwt', ...overrides });

  describe('when it reports', () => {
    it('POSTs the ordinals to the citation endpoint', async () => {
      reportCitation(ctx(), { applied: [3, 7] });
      await flush();
      const sent = fetchMock.callTo('/v1/mcp-proxy/context/citation');
      expect(sent.method).toBe('POST');
      expect(sent.body).toEqual({ applied: [3, 7] });
    });

    it('sends only the numbers: no identity of any kind', async () => {
      reportCitation(
        ctx({ workspaceId: 'ws-secret', agentId: 'agent-secret', sessionId: 'sess-secret' }),
        { applied: [1] },
      );
      await flush();
      const body = JSON.stringify(fetchMock.callTo('/context/citation').body);
      expect(body).toBe('{"applied":[1]}');
      expect(body).not.toContain('ws-secret');
      expect(body).not.toContain('sess-secret');
    });

    it('carries the bearer so the backend can resolve the session itself', async () => {
      reportCitation(ctx({ mcpSessionId: 'transport-1' }), { applied: [1] });
      await flush();
      const sent = fetchMock.callTo('/context/citation');
      expect(sent.headers['Authorization']).toBe('Bearer raw.jwt');
      expect(sent.headers['x-mcp-session-id']).toBe('transport-1');
    });

    it('truncates at 100 ordinals, matching the backend cap', async () => {
      const applied = Array.from({ length: 150 }, (_, i) => i + 1);
      reportCitation(ctx(), { applied });
      await flush();
      const body = fetchMock.callTo('/context/citation').body as { applied: number[] };
      expect(body.applied).toHaveLength(100);
      expect(body.applied[0]).toBe(1);
      expect(body.applied[99]).toBe(100);
    });

    it('drops non-positive and fractional ordinals but keeps the rest', async () => {
      reportCitation(ctx(), { applied: [0, -3, 2.5, 4, 9] });
      await flush();
      expect(fetchMock.callTo('/context/citation').body).toEqual({ applied: [4, 9] });
    });

    it('sends noise and wrong beside applied, as the backend reads them', async () => {
      reportCitation(ctx(), {
        applied: [3],
        noise: [1, 2],
        wrong: [{ n: 5, why: 'deploys moved to the release workflow' }],
      });
      await flush();
      expect(fetchMock.callTo('/context/citation').body).toEqual({
        applied: [3],
        noise: [1, 2],
        wrong: [{ ordinal: 5, reason: 'deploys moved to the release workflow' }],
      });
    });

    it('reports noise or wrong alone, with applied sent empty for an older backend', async () => {
      // An older backend 400s a report with no `applied` array.
      reportCitation(ctx(), { wrong: [{ n: 2 }] });
      await flush();
      expect(fetchMock.callTo('/context/citation').body).toEqual({
        applied: [],
        wrong: [{ ordinal: 2, reason: '' }],
      });
    });

    it('drops a wrong entry whose number is not a positive integer', async () => {
      reportCitation(ctx(), {
        noise: [0, 4],
        wrong: [
          { n: 0, why: 'zero' },
          { n: 1.5, why: 'fraction' },
          { n: 6, why: 'kept' },
        ],
      });
      await flush();
      expect(fetchMock.callTo('/context/citation').body).toEqual({
        applied: [],
        noise: [4],
        wrong: [{ ordinal: 6, reason: 'kept' }],
      });
    });

    it('defaults API_URL to localhost:3000', async () => {
      const restore = setEnv({ API_URL: undefined });
      reportCitation(ctx(), { applied: [1] });
      await flush();
      expect(fetchMock.calls[0].url).toBe('http://localhost:3000/v1/mcp-proxy/context/citation');
      restore();
    });
  });

  describe('when it declines', () => {
    it('says nothing when no ordinals were named', async () => {
      reportCitation(ctx(), { applied: undefined });
      reportCitation(ctx(), { applied: [] });
      await flush();
      expect(fetchMock.calls).toHaveLength(0);
    });

    it('says nothing without a bearer: it declines rather than asserting a key', async () => {
      reportCitation(ctx({ rawToken: undefined }), { applied: [1, 2] });
      await flush();
      expect(fetchMock.calls).toHaveLength(0);
    });

    it('says nothing when every ordinal was filtered out', async () => {
      reportCitation(ctx(), { applied: [0, -1, 1.5] });
      reportCitation(ctx(), { noise: [0], wrong: [{ n: -2, why: 'x' }] });
      await flush();
      expect(fetchMock.calls).toHaveLength(0);
    });
  });

  describe('it can never fail the call carrying it', () => {
    it('does not throw when the citation POST rejects', async () => {
      fetchMock.restore();
      fetchMock = mockFetch({ reject: new Error('citation endpoint down') });
      expect(() => reportCitation(ctx(), { applied: [1] })).not.toThrow();
      await flush();
    });

    it('logs the failure rather than swallowing it silently', async () => {
      // A citation channel that quietly stops working looks exactly like
      // agents that stopped citing.
      fetchMock.restore();
      fetchMock = mockFetch({ reject: new Error('citation endpoint down') });
      reportCitation(ctx(), { applied: [1] });
      await flush();
      expect(warn).toHaveBeenCalledWith(
        '[citation] failed to report applied ordinals',
        expect.objectContaining({ error: 'citation endpoint down' }),
      );
    });

    it('returns synchronously without awaiting the report', () => {
      // Fire-and-forget: the caller must not pay the round trip.
      fetchMock.restore();
      let settled = false;
      fetchMock = mockFetch(() => {
        settled = true;
        return { json: { ok: true } };
      });
      reportCitation(ctx(), { applied: [1] });
      expect(settled).toBe(true); // dispatched…
      // …and the function already returned; nothing awaited the response.
    });
  });

  it('documents the argument identically for every carrier', () => {
    expect(APPLIED_ARG_DESCRIPTION).toContain('<knowledge_graph>');
    expect(APPLIED_ARG_DESCRIPTION).toContain('Omit if none applied.');
    expect(NOISE_ARG_DESCRIPTION).toContain('<knowledge_graph>');
    expect(WRONG_ARG_DESCRIPTION).toContain('"why"');
  });
});
