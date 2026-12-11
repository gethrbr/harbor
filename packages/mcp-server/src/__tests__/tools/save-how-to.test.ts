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

const ROUTE = '/v1/mcp-proxy/how-tos/save';

const ARGS = {
  title: 'Release the CLI',
  whenToUse: 'When cutting a CLI release',
  body: '1. Bump the version.\n2. Run npm publish.',
};

interface SavedPage {
  id: string;
  title: string;
  version: number;
  created: boolean;
  unchanged: boolean;
  live: boolean;
  heldReason: string | null;
  liveVersion: number | null;
}

const PAGE: SavedPage = {
  id: 'ht_1',
  title: 'Release the CLI',
  version: 3,
  created: false,
  unchanged: false,
  live: true,
  heldReason: null,
  liveVersion: 3,
};

describe('harbor_save_how_to', () => {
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

  async function save(
    args: Record<string, unknown>,
    reply: MockResponseSpec,
    ctxOverrides: Partial<AgentContext> = {},
  ): Promise<{ text: string; error: boolean }> {
    fetchMock = mockFetch(reply);
    harness = await connectTestClient(createTestContext({ profile: 'LOCAL', ...ctxOverrides }));
    const result = await harness.client.callTool({ name: 'harbor_save_how_to', arguments: args });
    return { text: textOf(result), error: isError(result) };
  }

  function page(overrides: Partial<SavedPage>): MockResponseSpec {
    return { json: { success: true, data: { ...PAGE, ...overrides } } };
  }

  describe('the request', () => {
    it('sends spaceId over the old projectId, and the call originUrl over the connection one', async () => {
      await save(
        { ...ARGS, spaceId: 'sp-new', projectId: 'sp-old', originUrl: 'git@github.com:a/b.git' },
        page({}),
        { originUrl: 'https://github.com/c/d' },
      );

      expect(fetchMock!.callTo(ROUTE).body).toEqual({
        ...ARGS,
        spaceId: 'sp-new',
        originUrl: 'git@github.com:a/b.git',
      });
    });

    it('accepts the old projectId and the connection originUrl when nothing else is given', async () => {
      await save({ ...ARGS, projectId: 'sp-old' }, page({}), { originUrl: 'https://github.com/c/d' });

      expect(fetchMock!.callTo(ROUTE).body).toMatchObject({
        spaceId: 'sp-old',
        originUrl: 'https://github.com/c/d',
      });
    });
  });

  describe('live outcomes', () => {
    it('a new page is saved live', async () => {
      const out = await save(ARGS, page({ created: true, version: 1 }));

      expect(out.error).toBe(false);
      expect(out.text).toBe(
        'Saved "Release the CLI" as version 1. It is live: your agents see its title at the start of a session and can open it.',
      );
    });

    it('an edit is live and keeps earlier versions', async () => {
      const out = await save(ARGS, page({}));

      expect(out.text).toBe('Updated "Release the CLI" to version 3. It is live now, and earlier versions are kept.');
    });

    it('the same text again changes nothing', async () => {
      const out = await save(ARGS, page({ unchanged: true }));

      expect(out.text).toBe('"Release the CLI" already says exactly this (version 3). Nothing changed.');
    });
  });

  describe('held outcomes', () => {
    it.each([
      ['url', 'a link'],
      ['install', 'an install or download step'],
      ['shell', 'a risky shell command'],
      ['secret', 'something that looks like a secret (it was redacted)'],
    ])('names why a %s save waits and which version agents keep', async (reason, words) => {
      const out = await save(ARGS, page({ live: false, version: 4, heldReason: reason, liveVersion: 3 }));

      expect(out.text).toBe(
        `Saved "Release the CLI" as version 4, but it waits for a person before agents get it, because it adds ${words}. ` +
          'Agents keep getting version 3 until then. Tell the user, so they can approve it in Review in Harbor.',
      );
    });

    it("says a change to someone else's page waits", async () => {
      const out = await save(ARGS, page({ live: false, heldReason: 'others_page' }));

      expect(out.text).toContain('because it changes a page you did not write.');
    });

    it('with no known reason and nothing live, says nothing is served yet', async () => {
      const out = await save(
        ARGS,
        page({ live: false, unchanged: true, created: true, version: 1, heldReason: null, liveVersion: null }),
      );

      expect(out.text).toBe(
        '"Release the CLI" already says exactly this in version 1, but it waits for a person before agents get it. ' +
          'Nothing is served until a person approves it. Tell the user, so they can approve it in Review in Harbor.',
      );
    });
  });

  describe('failures', () => {
    it('passes the backend sentence on', async () => {
      const out = await save(ARGS, { status: 404, json: { success: false, error: 'No Space for this repo.' } });

      expect(out.error).toBe(true);
      expect(out.text).toBe('No Space for this repo.');
    });

    it('names the status when there is no sentence', async () => {
      const out = await save(ARGS, { status: 500, text: '' });

      expect(out.text).toBe('Failed to save the how-to: HTTP 500');
    });

    it('refuses a success with no page in it', async () => {
      const out = await save(ARGS, { json: { success: true } });

      expect(out.error).toBe(true);
      expect(out.text).toBe('Failed to save the how-to: malformed response (no data).');
    });

    it('reports a backend that cannot be reached', async () => {
      const out = await save(ARGS, { reject: new Error('socket hang up') });

      expect(out.text).toBe('Failed to save the how-to: socket hang up');
    });
  });

  it('a plain client gets the plain description and no originUrl argument', async () => {
    harness = await connectTestClient(createTestContext({ profile: 'PUBLIC' }));
    const { tools } = await harness.client.listTools();
    const tool = tools.find((t) => t.name === 'harbor_save_how_to');

    expect(tool?.description).toMatch(/^Saves a how-to in Harbor/);
    expect(Object.keys((tool?.inputSchema as { properties: Record<string, unknown> }).properties)).not.toContain(
      'originUrl',
    );
  });
});
