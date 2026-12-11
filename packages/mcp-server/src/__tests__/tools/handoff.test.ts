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
import { PICKED_NOTE_PREAMBLE } from '../../tools/handoff.js';
import type { AgentContext } from '../../types/index.js';

vi.mock('../../lib/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const ROUTE = '/v1/mcp-proxy/handoffs';

const SUMMARY = {
  id: 'hof_1',
  goal: 'Ship the login fix',
  repo: 'acme/app',
  branch: 'fix/login',
  vendor: 'cursor',
  createdAt: '2026-12-01T10:00:00.000Z',
  status: 'waiting' as const,
};

describe('harbor_handoff', () => {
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

  async function handoff(
    args: Record<string, unknown>,
    reply: MockResponseSpec,
    ctxOverrides: Partial<AgentContext> = {},
  ): Promise<{ text: string; error: boolean }> {
    fetchMock = mockFetch(reply);
    harness = await connectTestClient(createTestContext({ profile: 'LOCAL', ...ctxOverrides }));
    const result = await harness.client.callTool({ name: 'harbor_handoff', arguments: args });
    return { text: textOf(result), error: isError(result) };
  }

  describe('save', () => {
    it('posts the note with the given originUrl and confirms the save', async () => {
      const out = await handoff(
        { action: 'save', goal: 'Ship the login fix', next: 'Run the tests', originUrl: 'git@github.com:acme/app.git' },
        { json: { success: true, action: 'save', handoff: SUMMARY } },
        { originUrl: 'https://github.com/other/repo' },
      );

      expect(out.error).toBe(false);
      expect(out.text).toBe(
        'Saved the handoff "Ship the login fix" (hof_1). Saying "handoff pick" in any agent on this repo loads it.',
      );
      const call = fetchMock!.callTo(ROUTE);
      expect(call.method).toBe('POST');
      expect(call.body).toMatchObject({
        action: 'save',
        goal: 'Ship the login fix',
        next: 'Run the tests',
        originUrl: 'git@github.com:acme/app.git',
      });
    });

    it('falls back to the connection originUrl when the call names none', async () => {
      await handoff(
        { action: 'save', goal: 'g', next: 'n' },
        { json: { success: true, handoff: SUMMARY } },
        { originUrl: 'https://github.com/acme/app' },
      );

      expect(fetchMock!.callTo(ROUTE).body).toMatchObject({ originUrl: 'https://github.com/acme/app' });
    });

    it('does not claim a save the backend did not echo back', async () => {
      const out = await handoff({ action: 'save', goal: 'g', next: 'n' }, { json: { success: true } });

      expect(out.error).toBe(true);
      expect(out.text).toContain('not certain it was saved');
    });

    it('passes the backend sentence through on a refusal', async () => {
      const out = await handoff(
        { action: 'save', goal: 'g' },
        { status: 400, json: { success: false, error: 'A save needs a Next section.' } },
      );

      expect(out.error).toBe(true);
      expect(out.text).toBe('A save needs a Next section.');
    });

    it('names the action and status when the refusal has no sentence', async () => {
      const out = await handoff({ action: 'save', goal: 'g', next: 'n' }, { status: 500, json: {} });

      expect(out.text).toBe('Harbor could not save this handoff: HTTP 500.');
    });
  });

  describe('list', () => {
    it('lists waiting handoffs one per line', async () => {
      const out = await handoff(
        { action: 'list' },
        {
          json: {
            success: true,
            scope: 'waiting',
            handoffs: [SUMMARY, { ...SUMMARY, id: 'hof_2', branch: null, vendor: null, status: 'picked' }],
          },
        },
      );

      expect(out.text).toBe(
        [
          '2 handoff(s) waiting for you in this repo:',
          '- hof_1: "Ship the login fix", on fix/login, via cursor, 2026-12-01 (waiting)',
          '- hof_2: "Ship the login fix", 2026-12-01 (picked)',
        ].join('\n'),
      );
    });

    it('labels the recent scope differently', async () => {
      const out = await handoff({ action: 'list' }, { json: { success: true, scope: 'recent', handoffs: [SUMMARY] } });

      expect(out.text.split('\n')[0]).toBe('Your latest 1 handoff(s):');
    });

    it('says when nothing waits in this repo', async () => {
      const out = await handoff({ action: 'list' }, { json: { success: true, scope: 'waiting', handoffs: [] } });

      expect(out.text).toBe('No handoff is waiting for you in this repo.');
    });

    it('says when there are no handoffs at all', async () => {
      const out = await handoff({ action: 'list' }, { json: { success: true, scope: 'recent' } });

      expect(out.text).toBe('You have no handoffs yet.');
    });

    it('reports an unparseable backend reply as the error text', async () => {
      const out = await handoff({ action: 'list' }, { status: 502, text: 'Bad gateway' });

      expect(out.error).toBe(true);
      expect(out.text).toBe('Bad gateway');
    });
  });

  describe('pick', () => {
    it('wraps a picked note in <handoff_note> with its facts and git state', async () => {
      const out = await handoff(
        { action: 'pick', id: 'hof_1' },
        {
          json: {
            success: true,
            handoff: {
              ...SUMMARY,
              status: 'picked',
              headSha: '0123456789abcdef',
              note: '## Next\nRun the tests',
              gitState: { dirty: ['src/a.ts', 'src/b.ts'], unpushed: 2 },
            },
          },
        },
      );

      expect(out.error).toBe(false);
      const lines = out.text.split('\n');
      expect(lines[0]).toBe('<handoff_note>');
      expect(lines[1]).toBe(PICKED_NOTE_PREAMBLE);
      expect(lines[2]).toBe(
        'From you, via cursor, saved 2026-12-01T10:00:00.000Z, repo acme/app, branch fix/login, commit 012345678.',
      );
      expect(out.text).toContain('Uncommitted when saved: src/a.ts, src/b.ts.');
      expect(out.text).toContain('Commits not pushed when saved: 2.');
      expect(out.text).toContain('## Next\nRun the tests\n</handoff_note>');
      expect(fetchMock!.callTo(ROUTE).body).toMatchObject({ action: 'pick', id: 'hof_1' });
    });

    it('leaves out missing facts and a clean git state', async () => {
      const out = await handoff(
        { action: 'pick' },
        {
          json: {
            success: true,
            handoff: {
              ...SUMMARY,
              branch: null,
              vendor: null,
              headSha: null,
              note: 'body',
              gitState: { dirty: [], unpushed: 0 },
            },
          },
        },
      );

      expect(out.text).toContain('From you, saved 2026-12-01T10:00:00.000Z, repo acme/app.');
      expect(out.text).not.toContain('Uncommitted');
      expect(out.text).not.toContain('Commits not pushed');
    });

    it('asks which one when several could be meant', async () => {
      const out = await handoff(
        { action: 'pick' },
        { json: { success: true, handoff: null, candidates: [SUMMARY, { ...SUMMARY, id: 'hof_2' }] } },
      );

      expect(out.text.split('\n')[0]).toBe(
        '2 handoff(s) could be the one. Ask the person which, then call harbor_handoff with action "pick" and its id:',
      );
      expect(out.text).toContain('- hof_2: ');
    });

    it('says nothing is waiting in this repo', async () => {
      const out = await handoff({ action: 'pick' }, { json: { success: true, scope: 'waiting', candidates: [] } });

      expect(out.text).toBe(
        'No handoff is waiting for you in this repo, so there is nothing to pick up. Tell the person.',
      );
    });

    it('says there are no handoffs at all', async () => {
      const out = await handoff({ action: 'pick' }, { json: { success: true } });

      expect(out.text).toBe('You have no handoffs to pick up. Tell the person.');
    });

    it('names the pick action when the backend fails without a sentence', async () => {
      const out = await handoff({ action: 'pick' }, { status: 503, json: { success: false } });

      expect(out.text).toBe('Harbor could not pick up a handoff: HTTP 503.');
    });
  });

  it('reports a backend that cannot be reached', async () => {
    const out = await handoff({ action: 'list' }, { reject: new Error('ECONNREFUSED') });

    expect(out.error).toBe(true);
    expect(out.text).toBe(
      'Harbor could not reach its server for the handoff (ECONNREFUSED). Try again in a minute.',
    );
  });

  it('gives a plain client the plain description and no git arguments', async () => {
    harness = await connectTestClient(createTestContext({ profile: 'PUBLIC' }));
    const { tools } = await harness.client.listTools();
    const tool = tools.find((t) => t.name === 'harbor_handoff');

    expect(tool?.description).toMatch(/^Saves, lists or picks up a Harbor Handoff/);
    const properties = Object.keys((tool?.inputSchema as { properties: Record<string, unknown> }).properties);
    expect(properties).not.toContain('branch');
    expect(properties).not.toContain('files');
  });
});
