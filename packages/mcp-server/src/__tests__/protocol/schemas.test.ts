import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import {
  connectTestClient,
  mockFetch,
  setEnv,
  PROXY_ENV,
  type MockFetch,
  type TestClient,
} from '../harness.js';
import { createTestContext } from '../helpers.js';

async function rejects(
  client: TestClient['client'],
  name: string,
  args: Record<string, unknown>,
): Promise<boolean> {
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ text?: string }>;
    };
    if (result.isError !== true) return false;
    const text = (result.content ?? []).map((c) => c.text ?? '').join('');
    return text.includes('-32602');
  } catch (error) {
    return String((error as Error).message).includes('-32602');
  }
}

describe('tool argument schemas', () => {
  let harness: TestClient;
  let fetchMock: MockFetch;
  let restoreEnv: () => void;

  beforeEach(async () => {
    restoreEnv = setEnv(PROXY_ENV);
    // Accepted args must reach the backend, so every "valid" case needs a reply.
    fetchMock = mockFetch({ json: { success: true, context: 'ok', results: [], chunks: [] } });
    harness = await connectTestClient(
      // `claude-code`: the one client offered `applied` (`offersAppliedArg`).
      createTestContext({ sessionId: 'sess-schema', rawToken: undefined, clientName: 'claude-code' }),
    );
  });

  afterEach(async () => {
    await harness.close();
    fetchMock.restore();
    restoreEnv();
  });

  describe('harbor_record_learning', () => {
    const valid = { kind: 'CONVENTION', content: 'Always use named exports.' };

    it('requires kind and content', async () => {
      expect(await rejects(harness.client, 'harbor_record_learning', {})).toBe(true);
      expect(
        await rejects(harness.client, 'harbor_record_learning', { content: valid.content }),
      ).toBe(true);
      expect(
        await rejects(harness.client, 'harbor_record_learning', { kind: 'CONVENTION' }),
      ).toBe(true);
    });

    it('rejects a kind outside the enum', async () => {
      expect(
        await rejects(harness.client, 'harbor_record_learning', { ...valid, kind: 'RANDOM' }),
      ).toBe(true);
    });

    it('accepts every documented kind', async () => {
      for (const kind of ['CONVENTION', 'PATTERN', 'GOTCHA', 'PREFERENCE', 'FACT']) {
        expect(
          await rejects(harness.client, 'harbor_record_learning', { ...valid, kind }),
          kind,
        ).toBe(false);
      }
    });

    it('enforces content min 5 and hard max 8000: but NOT the 500 advisory', async () => {
      expect(
        await rejects(harness.client, 'harbor_record_learning', { ...valid, content: 'abcd' }),
      ).toBe(true);
      // 501 to 8000 chars must be accepted and stored, with a soft nudge,
      // never rejected at the schema.
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          content: 'c'.repeat(501),
        }),
      ).toBe(false);
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          content: 'c'.repeat(8_000),
        }),
      ).toBe(false);
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          content: 'c'.repeat(8_001),
        }),
      ).toBe(true);
    });

    it('accepts generous evidence rather than rejecting the whole learning', async () => {
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          evidence: {
            files: ['f'.repeat(1_000)],
            snippets: ['s'.repeat(2_000)],
            atomIds: ['a'.repeat(200)],
          },
        }),
      ).toBe(false);
    });

    it('accepts both scope shapes and rejects a malformed one', async () => {
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          scope: { level: 'workspace' },
        }),
      ).toBe(false);
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          scope: { level: 'space', spaceId: 'proj-1' },
        }),
      ).toBe(false);
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          scope: { level: 'space' },
        }),
      ).toBe(true);
      expect(
        await rejects(harness.client, 'harbor_record_learning', {
          ...valid,
          scope: { level: 'workspace', spaceId: 'proj-1' },
        }),
      ).toBe(true);
    });
  });

  describe('harbor_revoke_learning', () => {
    it('bounds id to 100 chars', async () => {
      expect(
        await rejects(harness.client, 'harbor_revoke_learning', { id: 'i'.repeat(101) }),
      ).toBe(true);
    });

    it('bounds contentMatch to 3..200 chars', async () => {
      expect(
        await rejects(harness.client, 'harbor_revoke_learning', { contentMatch: 'ab' }),
      ).toBe(true);
      expect(
        await rejects(harness.client, 'harbor_revoke_learning', {
          contentMatch: 'c'.repeat(201),
        }),
      ).toBe(true);
    });
  });

  // a page is up to 8,000 characters, the backend's own ceiling,
  // so a full page must be accepted here and one character more refused.
  describe('harbor_save_how_to', () => {
    const valid = {
      title: 'Release the CLI',
      whenToUse: 'A CLI change is merged.',
      body: '1. Bump the version. 2. Push the tag.',
    };

    it('requires title, whenToUse and body', async () => {
      for (const field of Object.keys(valid)) {
        const without = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field));
        expect(await rejects(harness.client, 'harbor_save_how_to', without), field).toBe(true);
      }
      expect(await rejects(harness.client, 'harbor_save_how_to', valid)).toBe(false);
    });

    it.each([
      ['title', 3, 120],
      ['whenToUse', 5, 300],
      ['body', 20, 8_000],
    ] as const)('bounds %s to %i..%i chars, at the exact edges', async (field, min, max) => {
      const at = (length: number) => ({ ...valid, [field]: 'c'.repeat(length) });
      expect(await rejects(harness.client, 'harbor_save_how_to', at(min - 1))).toBe(true);
      expect(await rejects(harness.client, 'harbor_save_how_to', at(min))).toBe(false);
      expect(await rejects(harness.client, 'harbor_save_how_to', at(max))).toBe(false);
      expect(await rejects(harness.client, 'harbor_save_how_to', at(max + 1))).toBe(true);
    });
  });

  describe('harbor_get_knowledge', () => {
    it('bounds howTo to the 120 chars a how-to title can have', async () => {
      expect(
        await rejects(harness.client, 'harbor_get_knowledge', { howTo: 't'.repeat(120) }),
      ).toBe(false);
      expect(
        await rejects(harness.client, 'harbor_get_knowledge', { howTo: 't'.repeat(121) }),
      ).toBe(true);
    });
  });

  describe('the shared `applied` citation argument', () => {
    const carriers = [
      ['harbor_get_knowledge', {}],
      ['harbor_record_learning', { kind: 'GOTCHA', content: 'A gotcha worth noting.' }],
    ] as const;

    it.each(carriers)('%s accepts up to 100 positive ints', async (name, base) => {
      expect(
        await rejects(harness.client, name, {
          ...base,
          applied: Array.from({ length: 100 }, (_, i) => i + 1),
        }),
      ).toBe(false);
    });

    it.each(carriers)('%s rejects >100, zero, negative and fractional', async (name, base) => {
      expect(
        await rejects(harness.client, name, {
          ...base,
          applied: Array.from({ length: 101 }, (_, i) => i + 1),
        }),
      ).toBe(true);
      for (const bad of [[0], [-1], [1.5]]) {
        expect(await rejects(harness.client, name, { ...base, applied: bad }), `${bad}`).toBe(
          true,
        );
      }
    });

    it.each(carriers)('%s accepts noise, and wrong with or without its why', async (name, base) => {
      // A `wrong` missing its `why` must not fail the
      // call it rides: the description asks for one, the backend files no
      // dispute without it.
      expect(
        await rejects(harness.client, name, {
          ...base,
          noise: [1, 2],
          wrong: [{ n: 3, why: 'moved to the release workflow' }, { n: 4 }],
        }),
      ).toBe(false);
      expect(await rejects(harness.client, name, { ...base, wrong: [{ n: 0 }] })).toBe(true);
    });

    it('is NOT offered on revoke_learning', async () => {
      // `harbor_fetch_source_ref` was the second name here and is deleted rather
      // than kept: `tools.find(...)?.inputSchema` on an unregistered tool yields
      // `{}`, which has no `applied` and would pass for the wrong reason.
      const { tools } = await harness.client.listTools();
      const schema = tools.find((t) => t.name === 'harbor_revoke_learning')?.inputSchema;
      expect(schema, 'harbor_revoke_learning is not registered').toBeDefined();
      const properties = (schema?.properties ?? {}) as Record<string, unknown>;
      expect(Object.keys(properties)).not.toContain('applied');
    });
  });

  it('rejects a call to a tool that does not exist', async () => {
    expect(await rejects(harness.client, 'harbor_delete_everything', {})).toBe(true);
  });
});
