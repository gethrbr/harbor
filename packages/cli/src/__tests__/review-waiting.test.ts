/**
 * The local app's Review nudge (`hooks/_review-waiting.mjs`): on a session's
 * first prompt, one line says how many learnings wait for the person's approval
 * and links the Review page. Nothing on later prompts, off the local app, or on
 * any fault.
 */
import { describe, expect, it } from 'vitest';

// @ts-expect-error - untyped `.mjs`, deliberate: this exercises the FILE the
// agent executes, not a re-typed copy of it.
import { reviewWaitingLine, reviewWaitingNotice } from '../../hooks/_review-waiting.mjs';

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const API = 'http://localhost:4100/v1';
const LOCAL_AUTH = { workspaceId: 'ws_1', webUrl: 'http://localhost:4100', apiUrl: API, runnerToken: 'runner-t' };

function notice(
  answer: Answer | null,
  overrides: Record<string, unknown> = {}
): Promise<{ line: string | null; asked: string[]; sentWith: string[] }> {
  const asked: string[] = [];
  const sentWith: string[] = [];
  const fetchJson = (url: string, authHeader: string): Promise<Answer | null> => {
    asked.push(url);
    sentWith.push(authHeader);
    return Promise.resolve(answer);
  };
  return (
    reviewWaitingNotice({
      apiBase: API,
      firstTurn: true,
      fetchJson,
      onePerson: () => true,
      readAuth: () => LOCAL_AUTH,
      ...overrides,
    }) as Promise<string | null>
  ).then((line) => ({ line, asked, sentWith }));
}

describe('the Review nudge', () => {
  it('names how many wait and links the Review page', async () => {
    const { line, asked } = await notice({ status: 200, body: { data: [{ id: 'a' }, { id: 'b' }] } });
    expect(line).toBe('⚓ Harbor: 2 learnings wait for your approval in Review: http://localhost:4100/review');
    expect(asked).toEqual([`${API}/workspaces/ws_1/context/recommendations?status=PENDING`]);
  });

  it('says one in the singular', () => {
    expect(reviewWaitingLine(1, 'http://localhost:4100/review')).toBe(
      '⚓ Harbor: 1 learning waits for your approval in Review: http://localhost:4100/review'
    );
  });

  it('says nothing when nothing waits', async () => {
    expect((await notice({ status: 200, body: { data: [] } })).line).toBeNull();
  });

  it('asks nothing after the first prompt', async () => {
    const { line, asked } = await notice({ status: 200, body: { data: [{ id: 'a' }] } }, { firstTurn: false });
    expect(line).toBeNull();
    expect(asked).toEqual([]);
  });

  it('asks nothing off the local app: the cloud tells people by email', async () => {
    const { line, asked } = await notice({ status: 200, body: { data: [{ id: 'a' }] } }, { onePerson: () => false });
    expect(line).toBeNull();
    expect(asked).toEqual([]);
  });

  it('says nothing on a refusal, a timeout or an odd answer', async () => {
    expect((await notice({ status: 500, body: null })).line).toBeNull();
    expect((await notice(null)).line).toBeNull();
    expect((await notice({ status: 200, body: { data: 'x' } })).line).toBeNull();
  });

  it('never throws', async () => {
    const fetchJson = (): Promise<never> => Promise.reject(new Error('down'));
    expect((await notice(null, { fetchJson })).line).toBeNull();
  });

  it("asks with the machine's sign-in, never the agent's MCP key", async () => {
    // The MCP key may not read the Review list: sent with it, every first prompt was
    // refused, and the refusal's heal rewrote the agent's config file each session.
    const { sentWith } = await notice({ status: 200, body: { data: [] } });
    expect(sentWith).toEqual(['Bearer runner-t']);
  });

  it('asks nothing when the sign-in has no runner token', async () => {
    const { line, asked } = await notice(
      { status: 200, body: { data: [{ id: 'a' }] } },
      { readAuth: () => ({ workspaceId: 'ws_1', apiUrl: API }) }
    );
    expect(line).toBeNull();
    expect(asked).toEqual([]);
  });

  it('falls back to the web app beside the API when the sign-in saved none', async () => {
    const { line } = await notice(
      { status: 200, body: [{ id: 'a' }] },
      { readAuth: () => ({ workspaceId: 'ws_1', apiUrl: API, runnerToken: 'runner-t' }) }
    );
    expect(line).toContain('Review: http://localhost:4100/review');
  });
});
