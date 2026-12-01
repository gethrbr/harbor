import { jest } from '@jest/globals';

interface GenerateArgs {
  prompt?: string;
  system?: { content: string };
  messages?: unknown[];
}
interface GenerateResult {
  text: string;
  output?: unknown;
  totalUsage: { inputTokens: number; outputTokens: number; totalTokens: number };
}

const generateText = jest.fn<(args: GenerateArgs) => Promise<GenerateResult>>();

jest.mock('ai', () => ({
  generateText: (args: GenerateArgs) => generateText(args),
  Output: { object: (spec: unknown) => spec },
}));

jest.mock('../provider-registry.js', () => ({
  getModel: () => ({ id: 'test-model' }),
  getModelByName: () => ({ id: 'test-model' }),
  resolveModelSelection: () => ({ provider: 'anthropic', model: 'test-model' }),
}));

import { z } from 'zod';

import { generateCompletion, generateStructuredObject } from '../llm.js';
import { PIIMaskingContext } from '../pii-masking.js';
import { attestNoThirdPartyText, maskWith, type PiiPosture } from '../pii-posture.js';

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A context that knows one person in the workspace, as a real caller's would. */
function contextWithPerson(): PIIMaskingContext {
  const ctx = new PIIMaskingContext();
  ctx.registerPerson('u_1', 'Dana Kaplan', 'dana@acme.dev');
  return ctx;
}

function completed(text: string): GenerateResult {
  return { text, totalUsage: USAGE };
}
function structured(output: unknown): GenerateResult {
  return { text: '', output, totalUsage: USAGE };
}

/** The single argument object the provider actually received. */
function sent(): GenerateArgs {
  expect(generateText).toHaveBeenCalledTimes(1);
  return generateText.mock.calls[0]![0];
}

beforeEach(() => {
  generateText.mockReset();
});

// ─────────────────────────────────────────────────────────────────────────────

describe('generateCompletion', () => {
  it('masks the prompt before the provider sees it', async () => {
    generateText.mockResolvedValue(completed('ok'));

    await generateCompletion({
      prompt: 'Dana Kaplan asked jane.doe@client.com to confirm',
      pii: maskWith(contextWithPerson()),
    });

    expect(sent().prompt).not.toContain('Dana Kaplan');
    expect(sent().prompt).not.toContain('jane.doe@client.com');
    expect(sent().prompt).toContain('Person A');
    expect(sent().prompt).toContain('client_a@external.local');
  });

  /**
   * The field a per-site masking scheme forgets. A system prompt is usually a
   * static template, which is exactly why nobody thinks about the day one is
   * assembled from workspace data.
   */
  it('masks the systemPrompt as well as the prompt', async () => {
    generateText.mockResolvedValue(completed('ok'));

    await generateCompletion({
      prompt: 'hello',
      systemPrompt: 'You are assisting Dana Kaplan.',
      pii: maskWith(contextWithPerson()),
    });

    expect(sent().system?.content).toBe('You are assisting Person A.');
  });

  it('unmasks the text it returns', async () => {
    generateText.mockResolvedValue(
      completed('Person A will email client_a@external.local')
    );

    const res = await generateCompletion({
      prompt: 'Dana Kaplan and jane.doe@client.com',
      pii: maskWith(contextWithPerson()),
    });

    expect(res.text).toBe('Dana Kaplan will email jane.doe@client.com');
  });

  it('sends and returns text verbatim when the call attests', async () => {
    generateText.mockResolvedValue(completed('Dana Kaplan'));
    const raw = 'Dana Kaplan asked jane.doe@client.com to confirm';

    const res = await generateCompletion({
      prompt: raw,
      pii: attestNoThirdPartyText('unit test, fixed strings'),
    });

    expect(sent().prompt).toBe(raw);
    expect(res.text).toBe('Dana Kaplan');
  });
});

describe('generateStructuredObject', () => {
  const Schema = z.object({ body: z.string() });

  it('masks the prompt and the system prompt', async () => {
    generateText.mockResolvedValue(structured({ body: 'x' }));

    await generateStructuredObject({
      prompt: 'ping jane.doe@client.com',
      systemPrompt: 'Dana Kaplan is the reviewer.',
      schema: Schema,
      pii: maskWith(contextWithPerson()),
    });

    expect(sent().prompt).toBe('ping client_a@external.local');
    expect(sent().system?.content).toBe('Person A is the reviewer.');
  });

  it('unmasks every string leaf, however deeply nested', async () => {
    const Deep = z.object({
      atoms: z.array(
        z.object({ body: z.string(), tags: z.array(z.string()) })
      ),
      meta: z.object({ note: z.string() }),
    });
    generateText.mockResolvedValue(
      structured({
        atoms: [
          {
            body: 'Escalate to client_a@external.local',
            tags: ['owner:Person A'],
          },
        ],
        meta: { note: 'raised by Person A' },
      })
    );

    const { data } = await generateStructuredObject({
      prompt: 'Dana Kaplan / jane.doe@client.com',
      schema: Deep,
      pii: maskWith(contextWithPerson()),
    });

    expect(data).toEqual({
      atoms: [
        {
          body: 'Escalate to jane.doe@client.com',
          tags: ['owner:Dana Kaplan'],
        },
      ],
      meta: { note: 'raised by Dana Kaplan' },
    });
  });

  it('leaves non-string leaves exactly as they were', async () => {
    const Scores = z.object({
      scores: z.array(z.object({ i: z.number(), s: z.number() })),
      ok: z.boolean(),
      note: z.string().nullable(),
    });
    generateText.mockResolvedValue(
      structured({ scores: [{ i: 1, s: 0.5 }], ok: true, note: null })
    );

    const { data } = await generateStructuredObject({
      prompt: 'jane.doe@client.com',
      schema: Scores,
      pii: maskWith(new PIIMaskingContext()),
    });

    expect(data).toEqual({ scores: [{ i: 1, s: 0.5 }], ok: true, note: null });
  });

  it('passes the object through untouched when the call attests', async () => {
    generateText.mockResolvedValue(structured({ body: 'Person A' }));

    const { data } = await generateStructuredObject({
      prompt: 'Dana Kaplan',
      schema: Schema,
      pii: attestNoThirdPartyText('fixed enum values only'),
    });

    expect(sent().prompt).toBe('Dana Kaplan');
    expect(data).toEqual({ body: 'Person A' });
  });
});

/**
 * The golden negative set, asserted end to end at the wire.
 *
 * `pii-detect.test.ts` proves the detector leaves these alone. This proves the
 * whole chokepoint does: nothing between `maskWith` and the provider call
 * redacts infrastructure values as if they were personal. A brain that
 * cannot say `8.8.8.8` is worse at the topics it is most useful for.
 */
describe('infrastructure knowledge survives the chokepoint', () => {
  const RUNBOOK = [
    'Set the resolver to 8.8.8.8 before failing over.',
    'Block 169.254.169.254 at the egress proxy.',
    'Health checks hit 127.0.0.1 on the sidecar port.',
    'Use 192.168.1.1 as the gateway in the sample config.',
    'TEST-NET addresses like 203.0.113.5 are safe in examples.',
    'Bounces route to alerts@gethrbr.com via SES.',
    'Escalate to support@gethrbr.com during business hours.',
  ].join('\n');

  it.each([
    ['a bare context', () => maskWith(new PIIMaskingContext())],
    ['a context with a registered person', () => maskWith(contextWithPerson())],
  ])('sends the runbook verbatim under %s', async (_label, makePosture) => {
    generateText.mockResolvedValue(completed('ok'));

    await generateCompletion({
      prompt: RUNBOOK,
      pii: makePosture() as PiiPosture,
    });

    expect(sent().prompt).toBe(RUNBOOK);
  });
});
