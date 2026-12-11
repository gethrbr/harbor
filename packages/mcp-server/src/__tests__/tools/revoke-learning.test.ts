import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROXY_ENV,
  connectTestClient,
  isError,
  mockFetch,
  setEnv,
  textOf,
  type MockFetch,
  type MockResponseSpec,
  type TestClient,
} from '../harness.js';
import { createTestContext } from '../helpers.js';
import type { AgentContext } from '../../types/index.js';

vi.mock('../../lib/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const REVOKE_ROUTE = '/v1/mcp-proxy/session-learnings/revoke';

describe('harbor_revoke_learning', () => {
  let restoreEnv: () => void;
  let fetchMock: MockFetch | undefined;
  let harness: TestClient | undefined;

  beforeEach(() => {
    restoreEnv = setEnv({ ...PROXY_ENV });
  });

  afterEach(async () => {
    fetchMock?.restore();
    fetchMock = undefined;
    await harness?.close();
    harness = undefined;
    restoreEnv();
  });

  async function revoke(
    args: Record<string, unknown>,
    reply: MockResponseSpec,
    ctxOverrides: Partial<AgentContext> = {},
  ): Promise<{ text: string; error: boolean }> {
    fetchMock = mockFetch(reply);
    harness = await connectTestClient(
      createTestContext({ profile: 'LOCAL', sessionId: 'sess-1', ...ctxOverrides }),
    );
    const result = await harness.client.callTool({ name: 'harbor_revoke_learning', arguments: args });
    return { text: textOf(result), error: isError(result) };
  }

  describe('refusals before any request', () => {
    it('refuses without a session and sends nothing', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { json: { ok: true } }, { sessionId: undefined });

      expect(out.error).toBe(true);
      expect(out.text).toBe('Cannot revoke learning: no session context.');
      expect(fetchMock?.calls).toHaveLength(0);
    });

    it('refuses when neither id nor contentMatch is given', async () => {
      const out = await revoke({}, { json: { ok: true } });

      expect(out.error).toBe(true);
      expect(out.text).toBe('Provide either `id` or `contentMatch`.');
      expect(fetchMock?.calls).toHaveLength(0);
    });

    it('treats an id of only "#" and spaces as no id', async () => {
      const out = await revoke({ id: ' # ' }, { json: { ok: true } });

      // "#" trims to "" after the strip, so the call has nothing to go on.
      expect(out.error).toBe(true);
      expect(fetchMock?.calls).toHaveLength(0);
    });
  });

  describe('the request', () => {
    it('posts the session, the id without its printed "#", and the reason', async () => {
      await revoke(
        { id: '#lrn_a3f1', reason: 'We use pnpm, not npm.' },
        { json: { ok: true, id: 'lrn_a3f1' } },
      );

      const call = fetchMock!.callTo(REVOKE_ROUTE);
      expect(call.url).toBe(`${PROXY_ENV.API_URL}${REVOKE_ROUTE}`);
      expect(call.method).toBe('POST');
      expect(call.headers['x-mcp-secret']).toBe(PROXY_ENV.MCP_SECRET);
      expect(call.body).toEqual({ sessionId: 'sess-1', id: 'lrn_a3f1', reason: 'We use pnpm, not npm.' });
    });

    it('sends contentMatch and leaves out id and reason when they are absent', async () => {
      await revoke({ contentMatch: 'always use tabs' }, { json: { ok: true, id: 'lrn_b2' } });

      expect(fetchMock!.callTo(REVOKE_ROUTE).body).toEqual({
        sessionId: 'sess-1',
        contentMatch: 'always use tabs',
      });
    });
  });

  describe('successful outcomes', () => {
    it('names the revoked rule and its text', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { json: { ok: true, content: 'Use tabs' } });

      expect(out.error).toBe(false);
      expect(out.text).toBe('Revoked #lrn_a1 ("Use tabs").');
    });

    it('says when it came from an earlier session, was live, and matched by content', async () => {
      const out = await revoke(
        { contentMatch: 'use tabs for indent' },
        { json: { ok: true, id: 'lrn_c3', crossSession: true, reversed: true, contentMatched: true } },
      );

      expect(out.text).toBe(
        'Revoked #lrn_c3. It was recorded in an earlier session. It was live in Harbor and has been removed from recall. (matched by content)',
      );
    });

    it('reports an already-revoked row as ok', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { json: { ok: true, alreadyRevoked: true } });

      expect(out.error).toBe(false);
      expect(out.text).toBe('Already revoked: #lrn_a1.');
    });

    it('reports a retired hand-written rule, with its text and how it matched', async () => {
      const out = await revoke(
        { contentMatch: 'deploy on fridays' },
        { json: { ok: true, retired: true, id: 'r_9', content: 'Deploy on Fridays', contentMatched: true } },
      );

      expect(out.error).toBe(false);
      expect(out.text).toContain('Retired #r_9 ("Deploy on Fridays"), a rule you wrote');
      expect(out.text).toContain('(matched by content)');
    });

    it('reports a new dispute', async () => {
      const out = await revoke(
        { id: 'lrn_a1', reason: 'It is the other way round.' },
        { json: { ok: true, disputed: true } },
      );

      expect(out.error).toBe(false);
      expect(out.text).toContain('Not removed: #lrn_a1 cannot be retired from this session, so it is now marked disputed.');
    });

    it('reports a dispute that already existed, naming "that rule" when no id is known', async () => {
      const out = await revoke(
        { contentMatch: 'use the old api client', reason: 'It was replaced.' },
        { json: { ok: true, disputed: true, alreadyDisputed: true } },
      );

      expect(out.text).toContain('Not removed: that rule cannot be retired from this session, and it is already marked disputed');
    });
  });

  describe('transport failures', () => {
    it('explains a 403 on a hand-written rule without the dispute hint', async () => {
      const out = await revoke(
        { id: 'r_1' },
        { status: 403, json: { error: 'forbidden', written: true } },
      );

      expect(out.error).toBe(true);
      expect(out.text).toContain('Not removed: #r_1 is a rule you wrote by hand');
      expect(out.text).not.toContain('reason');
    });

    it('adds the dispute hint to a 403 when no reason was given', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { status: 403, json: { error: 'no publish right' } });

      expect(out.error).toBe(true);
      expect(out.text).toMatch(/^Failed to revoke learning: no publish right\. If the user said it is wrong/);
    });

    it('leaves the hint off a 403 that already carried a reason', async () => {
      const out = await revoke(
        { id: 'lrn_a1', reason: 'Not true any more.' },
        { status: 403, json: { error: 'no publish right' } },
      );

      expect(out.text).toBe('Failed to revoke learning: no publish right');
    });

    it('passes an unparseable error body through as the error', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { status: 502, text: '<html>Bad gateway</html>' });

      expect(out.error).toBe(true);
      expect(out.text).toBe('Failed to revoke learning: <html>Bad gateway</html>');
    });

    it('reports a backend that cannot be reached', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { reject: new Error('ECONNREFUSED') });

      expect(out.error).toBe(true);
      expect(out.text).toBe('Failed to revoke learning: ECONNREFUSED');
    });
  });

  describe('application refusals (ok: false)', () => {
    it('not_found in this session lists the recent learnings', async () => {
      const out = await revoke(
        { contentMatch: 'nothing like this' },
        {
          json: {
            ok: false,
            error: 'not_found',
            similar: [
              { id: 'row-1', shortId: 'lrn_x1', kind: 'convention', content: 'Use tabs' },
              { id: 'row-2', shortId: null, kind: null, content: 'y'.repeat(150) },
            ],
          },
        },
      );

      expect(out.error).toBe(true);
      expect(out.text).toContain('No matching learning in this session.');
      expect(out.text).toContain('#lrn_x1 [convention] Use tabs');
      // No short id falls back to the row id, no kind prints "?", and long text is cut at 100.
      expect(out.text).toContain(`#row-2 [?] ${'y'.repeat(99)}…`);
    });

    it('not_found across all sessions says where it looked and lists nothing when empty', async () => {
      const out = await revoke(
        { contentMatch: 'nothing like this' },
        { json: { ok: false, error: 'not_found', searchedAllSessions: true } },
      );

      expect(out.text).toContain('Harbor searched this session, the learnings you recorded in earlier sessions');
      expect(out.text).not.toContain('Recent learnings');
    });

    it('phrase_too_short asks for an id or a longer phrase', async () => {
      const out = await revoke(
        { contentMatch: 'tabs' },
        { json: { ok: false, error: 'phrase_too_short', similar: [{ id: 'a', content: 'Use tabs' }] } },
      );

      expect(out.error).toBe(true);
      expect(out.text).toContain('it needs at least 12 characters and 2 words');
      expect(out.text).toContain('Recent learnings:\n  #a [?] Use tabs');
    });

    it('ambiguous lists the candidates to pick from', async () => {
      const out = await revoke(
        { contentMatch: 'use tabs' },
        {
          json: {
            ok: false,
            error: 'ambiguous',
            candidates: [
              { id: '1', shortId: 'lrn_1', kind: 'convention', content: 'Use tabs in Go' },
              { id: '2', shortId: 'lrn_2', kind: 'convention', content: 'Use tabs in Make' },
            ],
          },
        },
      );

      expect(out.error).toBe(true);
      expect(out.text).toBe(
        'Multiple learnings match. Pick one by id and call harbor_revoke_learning again:\n' +
          '  #lrn_1 [convention] Use tabs in Go\n  #lrn_2 [convention] Use tabs in Make',
      );
    });

    it('already_promoted by policy explains the publish right and adds the dispute hint', async () => {
      const out = await revoke(
        { id: 'lrn_a1' },
        { json: { ok: false, error: 'already_promoted', autoApproved: true, recommendationId: 'rec-7' } },
      );

      expect(out.error).toBe(true);
      expect(out.text).toContain("auto-added by the workspace's capture policy");
      expect(out.text).toContain('rec-7');
      expect(out.text).toContain('call harbor_revoke_learning again with `reason`');
    });

    it('already_promoted by a reviewer points at /review, with no hint when a reason was given', async () => {
      const out = await revoke(
        { id: 'lrn_a1', reason: 'Wrong now.' },
        { json: { ok: false, error: 'already_promoted', autoApproved: false } },
      );

      expect(out.text).toBe(
        'Cannot revoke: this learning was already approved in Review and is live in the knowledge graph. Tell the user to edit/remove it at /review (recommendation unknown).',
      );
    });

    it('an unknown error code is passed through', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { json: { ok: false, error: 'rate_limited' } });

      expect(out.error).toBe(true);
      expect(out.text).toBe('Failed to revoke learning: rate_limited');
    });

    it('a body with no error at all reports the HTTP status', async () => {
      const out = await revoke({ id: 'lrn_a1' }, { status: 200, json: {} });

      expect(out.text).toBe('Failed to revoke learning: HTTP 200');
    });
  });
});
