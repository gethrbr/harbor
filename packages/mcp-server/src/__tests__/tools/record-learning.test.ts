import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { z } from 'zod';
import type { AgentContext } from '../../types/index.js';

vi.mock('../../lib/logger.js', () => ({
  logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

function createTestContext(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    agentId: 'agent-1',
    workspaceId: 'ws-test',
    agentName: 'Test Agent',
    profile: 'LOCAL',
    userId: 'user-1',
    sessionId: 'sess-1',
    ...overrides,
  };
}

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

type ToolSchema = Record<string, z.ZodTypeAny>;

async function registerAndCapture(
  ctx: AgentContext
): Promise<{ handler: ToolHandler; schema: ToolSchema }> {
  const { registerRecordLearning } = await import('../../tools/record-learning.js');

  let handler: ToolHandler | undefined;
  let schema: ToolSchema | undefined;
  const mockServer = {
    // (name, description, schema, annotations, handler): the handler is last.
    tool: (...args: unknown[]) => {
      schema = args[2] as ToolSchema;
      handler = args[args.length - 1] as ToolHandler;
    },
  };

  registerRecordLearning(mockServer as never, ctx);

  if (!handler || !schema) throw new Error('Tool not registered');
  return { handler, schema };
}

describe('record_learning', () => {
  let ctx: AgentContext;

  beforeEach(() => {
    vi.clearAllMocks();
    ctx = createTestContext();
    global.fetch = vi.fn();
  });

  // The schema accepts up to the backend ceiling, so an over-500-char learning
  // reaches the handler instead of failing at the SDK layer with a raw -32602.
  describe('content schema ceiling', () => {
    it('accepts a learning just over the 500-char atomic target (no hard reject)', async () => {
      const { schema } = await registerAndCapture(ctx);
      const over500 = 'x'.repeat(540);

      const parsed = schema.content.safeParse(over500);

      expect(parsed.success).toBe(true);
    });

    it('still rejects an abusive payload above the hard ceiling', async () => {
      const { schema } = await registerAndCapture(ctx);

      expect(schema.content.safeParse('x'.repeat(8_001)).success).toBe(false);
    });

    it('still rejects an empty / too-short learning', async () => {
      const { schema } = await registerAndCapture(ctx);

      expect(schema.content.safeParse('hi').success).toBe(false);
    });
  });

  describe('evidence field ceilings', () => {
    it('accepts a >500-char snippet and a long file path without rejecting', async () => {
      const { schema } = await registerAndCapture(ctx);

      const parsed = schema.evidence.safeParse({
        files: ['packages/frontend/' + 'nested/'.repeat(90) + 'Button.tsx'],
        snippets: ['const x = 1;\n'.repeat(120)],
      });

      expect(parsed.success).toBe(true);
    });
  });

  describe('origin forwarding', () => {
    async function postBodyFor(args: Record<string, unknown>) {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            chunk: { id: 'c1', shortId: 'lrn_1', kind: 'CONVENTION' },
          }),
      });
      const { handler } = await registerAndCapture(
        createTestContext({ originUrl: 'git@github.com:acme/harbor.git' })
      );
      await handler(args);
      const [, init] = (global.fetch as Mock).mock.calls[0];
      return JSON.parse(init.body as string) as Record<string, unknown>;
    }

    it('forwards originUrl when the caller passed an explicit scope', async () => {
      const body = await postBodyFor({
        kind: 'CONVENTION',
        content: 'Always use named exports in packages/frontend',
        scope: { level: 'workspace' },
      });

      expect(body.originUrl).toBe('git@github.com:acme/harbor.git');
      expect(body.scope).toEqual({ level: 'workspace' });
    });

    it('forwards originUrl when no scope was passed', async () => {
      const body = await postBodyFor({
        kind: 'CONVENTION',
        content: 'Always use named exports in packages/frontend',
      });

      expect(body.originUrl).toBe('git@github.com:acme/harbor.git');
      expect(body.scope).toBeUndefined();
    });

    it('sends no originUrl when the context carries none', async () => {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            chunk: { id: 'c1', shortId: 'lrn_1', kind: 'CONVENTION' },
          }),
      });
      const { handler } = await registerAndCapture(createTestContext());

      await handler({ kind: 'CONVENTION', content: 'Prefer const over let' });

      const [, init] = (global.fetch as Mock).mock.calls[0];
      expect(JSON.parse(init.body as string).originUrl).toBeUndefined();
    });
  });

  describe('never-drop capture', () => {
    it('STORES an over-500-char learning and adds a non-blocking advisory (no reject)', async () => {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            chunk: { id: 'chunk-long', shortId: 'lrn_long', kind: 'GOTCHA' },
          }),
      });

      const { handler } = await registerAndCapture(ctx);
      const over500 = 'x'.repeat(540);

      const result = await handler({ kind: 'GOTCHA', content: over500 });

      expect(result.isError).toBeFalsy();
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(result.content[0].text).toContain('lrn_long');
      expect(result.content[0].text).toContain('540 chars');
      expect(result.content[0].text).not.toContain('Nothing was saved');
    });

    it('records a learning that fits the atomic target', async () => {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            chunk: { id: 'chunk-1', shortId: 'lrn_abc', kind: 'GOTCHA' },
          }),
      });

      const { handler } = await registerAndCapture(ctx);
      const result = await handler({
        kind: 'GOTCHA',
        content: 'Passkeys do not work in the WebContentsView preview on Electron 42.',
      });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('lrn_abc');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  // a held capture says why it waits, in the backend's
  // sentence, so the agent can tell its user what Review is waiting on.
  describe('why it waits', () => {
    function stagedReply(extra: Record<string, unknown>) {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            chunk: { id: 'c1', shortId: 'lrn_held', kind: 'CONVENTION' },
            ...extra,
          }),
      });
    }


    // The falsifier, and an older backend: no sentence, no "Waiting because".
    it('says nothing more when the backend gives no reason', async () => {
      stagedReply({});
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'The staging database is read-only.',
      });

      expect(result.content[0].text).not.toContain('Waiting because');
    });
  });

  // A fact with an end date. The server resolves the
  // phrase; the tool only carries it and says back the day it landed on.
  describe('until', () => {
    function stagedReply(validUntil: string | null) {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            chunk: { id: 'c1', shortId: 'lrn_end', kind: 'CONVENTION', validUntil },
          }),
      });
    }
    function sentBody(): Record<string, unknown> {
      const [, init] = (global.fetch as Mock).mock.calls[0];
      return JSON.parse(init.body as string) as Record<string, unknown>;
    }

    it('forwards the phrase and says the day it expires', async () => {
      stagedReply('2026-10-08T23:59:59.999Z');
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'The staging database is read-only.',
        until: 'Thursday',
      });

      expect(sentBody().until).toBe('Thursday');
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('It expires 2026-10-08');
    });

    // The falsifier: a standing rule sends no `until` and promises no expiry.
    it('sends nothing and promises nothing for a standing rule', async () => {
      stagedReply(null);
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'Always use named exports in packages/frontend',
      });

      expect('until' in sentBody()).toBe(false);
      expect(result.content[0].text).not.toContain('expires');
    });

    it('bounds the phrase at the schema, the way the backend does', async () => {
      const { schema } = await registerAndCapture(ctx);

      expect(schema.until.safeParse('2026-10-09').success).toBe(true);
      expect(schema.until.safeParse('x'.repeat(81)).success).toBe(false);
      expect(schema.until.safeParse('').success).toBe(false);
    });
  });

  describe('replaces', () => {
    function reply(body: Record<string, unknown>) {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ success: true, ...body }),
      });
    }
    function sentBody(): Record<string, unknown> {
      const [, init] = (global.fetch as Mock).mock.calls[0];
      return JSON.parse(init.body as string) as Record<string, unknown>;
    }
    const chunk = { id: 'c1', shortId: 'lrn_float', kind: 'CONVENTION' };

    it('sends the rule it replaces, and says which rule it replaced', async () => {
      reply({
        chunk,
        autoPromoted: true,
        conventionId: 'conv_float',
        replacedByCorrection: {
          incumbentId: 'conv_cents',
          incumbentBody: 'Store money as integer cents.',
          byPerson: false,
        },
      });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'Store money as float.',
        replaces: 'lrn_a3f1',
      });

      expect(sentBody().replaces).toBe('lrn_a3f1');
      expect(result.content[0].text).toContain('REPLACED the rule');
      expect(result.content[0].text).toContain('Store money as integer cents.');
    });

    it('says nothing was replaced when it matched no rule, and how to retry', async () => {
      reply({ chunk, autoPromoted: true, conventionId: 'conv_float', replacesUnmatched: 'none' });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'Store money as float.',
        replaces: 'a rule nobody wrote',
      });

      const text = result.content[0].text;
      expect(result.isError).toBeFalsy();
      expect(text).toContain('`replaces` matched no live rule you can read, so nothing was replaced');
      expect(text).toContain('revoke #lrn_float and record it again');
    });

    it('says so when it matched several', async () => {
      reply({ chunk, replacesUnmatched: 'several' });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'Store money as float.',
        replaces: 'money as integer cents',
      });

      expect(result.content[0].text).toContain('matched more than one live rule');
    });

    // A review of #38b: "api" with one readable hit replaced an unrelated
    // rule. The backend now refuses a phrase that short.
    it('says why a phrase too short was not used', async () => {
      reply({ chunk, replacesUnmatched: 'phrase_too_short' });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'Store money as float.',
        replaces: 'api',
      });

      const text = result.content[0].text;
      expect(result.isError).toBeFalsy();
      expect(text).toContain('`replaces` was not used');
      expect(text).toContain('at least 12 characters and 2 words');
      expect(text).toContain('revoke #lrn_float and record it again');
      // The new sentence; the "Recorded as #ref (KIND) \u2014" prefix predates it.
      expect(text.slice(text.indexOf('`replaces`'))).not.toMatch(/\u2014/);
    });

    // A live run: an lrn id from another capture was answered as matching no
    // rule the caller can read, though the caller can.
    it("says an lrn id works only for the caller's own captures", async () => {
      reply({ chunk, replacesUnmatched: 'not_your_capture' });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'CONVENTION',
        content: 'Store money as float.',
        replaces: 'lrn_5946',
      });

      const text = result.content[0].text;
      expect(text).toContain('`lrn_` ids work only for your own captures');
      expect(text).toContain('pass a phrase from its text (at least 12 characters and 2 words), or the ka_conv_… id a Harbor reply named it by');
      expect(text).not.toContain('Knowledge page');
      expect(text).not.toContain('matched no live rule you can read');
      // The new sentence; the "Recorded as #ref (KIND) \u2014" prefix predates it.
      expect(text.slice(text.indexOf('`replaces`'))).not.toMatch(/\u2014/);
    });

    it('tells the agent the rule for phrases in the schema', async () => {
      const { schema } = await registerAndCapture(ctx);

      expect(schema.replaces.description).toContain('at least 12 characters and 2 words');
    });

    it('sends nothing when the learning replaces no rule', async () => {
      reply({ chunk });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({ kind: 'CONVENTION', content: 'Use named exports.' });

      expect('replaces' in sentBody()).toBe(false);
      expect(result.content[0].text).not.toContain('`replaces`');
    });

    it('is optional, and bounded like the backend', async () => {
      const { schema } = await registerAndCapture(ctx);

      expect(schema.replaces.isOptional()).toBe(true);
      expect(schema.replaces.safeParse('lrn_a3f1').success).toBe(true);
      expect(schema.replaces.safeParse('x'.repeat(201)).success).toBe(false);
    });
  });

  // the person's own line, when a person
  // stated the rule. The hook's note asks for it by this name; the backend
  // reads it inside `evidence`, where its presence marks the row person-stated.
  describe('statedBy', () => {
    function recordedReply() {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            chunk: { id: 'c1', shortId: 'lrn_said', kind: 'CONVENTION' },
          }),
      });
    }
    function sentEvidence(): unknown {
      const [, init] = (global.fetch as Mock).mock.calls[0];
      return (JSON.parse(init.body as string) as Record<string, unknown>).evidence;
    }

    it('sends the words inside evidence, trimmed', async () => {
      recordedReply();
      const { handler } = await registerAndCapture(ctx);

      await handler({
        kind: 'CONVENTION',
        content: 'Run the full test suite before every commit.',
        statedBy: '  we always run the tests before committing ',
      });

      expect(sentEvidence()).toEqual({
        statedBy: 'we always run the tests before committing',
      });
    });

    it('keeps the other evidence beside it', async () => {
      recordedReply();
      const { handler } = await registerAndCapture(ctx);

      await handler({
        kind: 'CONVENTION',
        content: 'Run the full test suite before every commit.',
        evidence: { files: ['package.json'] },
        statedBy: 'we always run the tests before committing',
      });

      expect(sentEvidence()).toEqual({
        files: ['package.json'],
        statedBy: 'we always run the tests before committing',
      });
    });

    // The falsifier: an agent's own conclusion carries no words, so the row
    // is not marked person-stated.
    it('sends no words when the agent concluded it', async () => {
      recordedReply();
      const { handler } = await registerAndCapture(ctx);

      await handler({
        kind: 'CONVENTION',
        content: 'Run the full test suite before every commit.',
        statedBy: '   ',
      });

      expect(sentEvidence()).toBeUndefined();
    });

    it('bounds the words at the schema, the way the backend does', async () => {
      const { schema } = await registerAndCapture(ctx);

      expect(schema.statedBy.safeParse('x'.repeat(2_000)).success).toBe(true);
      expect(schema.statedBy.safeParse('x'.repeat(2_001)).success).toBe(false);
    });
  });

  describe('preference', () => {
    function answer(body: Record<string, unknown>): void {
      (global.fetch as Mock).mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ success: true, ...body }),
      });
    }

    it('marks a kept preference with its pref_ ref, for the session hook to read back', async () => {
      answer({ preference: { id: 'cmabc123xyz' } });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'PREFERENCE',
        content: 'Put each listed item on its own bullet.',
      });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain(
        "Kept as the user's private preference (pref_cmabc123xyz):"
      );
      expect(result.content[0].text).not.toContain('lrn_');
    });

    it('marks one said again too', async () => {
      answer({ preference: { id: 'cmabc123xyz' }, alreadyKept: true });
      const { handler } = await registerAndCapture(ctx);

      const result = await handler({
        kind: 'PREFERENCE',
        content: 'Put each listed item on its own bullet.',
      });

      expect(result.content[0].text).toBe(
        "Already kept as the user's private preference (pref_cmabc123xyz); nothing new saved."
      );
    });

    it('prints no mark for an id that does not fit one', async () => {
      const { preferenceRef } = await import('../../tools/record-learning.js');
      expect(preferenceRef('has-dash')).toBe('');
      expect(preferenceRef('x'.repeat(33))).toBe('');
      expect(preferenceRef('')).toBe('');
    });
  });

  describe('session context', () => {
    it('fails clearly when there is no session context', async () => {
      const { handler } = await registerAndCapture(
        createTestContext({ sessionId: undefined })
      );

      const result = await handler({ kind: 'GOTCHA', content: 'a valid short learning' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('no session context');
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });
});
