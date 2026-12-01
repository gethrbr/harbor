/* eslint-disable @typescript-eslint/no-restricted-imports -- the chokepoint
   rule keeps production code off the SDKs; this test needs the real SDKs to read
   the wire body, behind a fake fetch, and calls nothing over the network. */
import { jest } from '@jest/globals';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, type LanguageModel } from 'ai';
import { z } from 'zod';

type ProviderName = 'anthropic' | 'openai';

let provider: ProviderName = 'anthropic';
let model: LanguageModel;

jest.mock('../provider-registry.js', () => ({
  getModel: () => model,
  getModelByName: () => model,
  resolveModelSelection: () => ({ provider, model: 'test-model' }),
}));

import { generateCompletion, generateStructuredObject } from '../llm.js';
import { attestNoThirdPartyText } from '../pii-posture.js';

const SYSTEM = 'You check ONE fact. Answer keep or drop.';
const PII = attestNoThirdPartyText('test: fixed strings, no third-party text');

const bodies: Record<string, unknown>[] = [];

async function fakeFetch(_url: unknown, init?: { body?: unknown }): Promise<globalThis.Response> {
  bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
  return new globalThis.Response(JSON.stringify({ error: { message: 'stop here' } }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  });
}

function useProvider(name: ProviderName): void {
  provider = name;
  const fetch = fakeFetch as unknown as typeof globalThis.fetch;
  if (name === 'anthropic') model = createAnthropic({ apiKey: 'test', fetch })('claude-haiku-5-5');
  if (name === 'openai') model = createOpenAI({ apiKey: 'test', fetch })('gpt-4o-mini');
}

/** The one body the last call sent. */
function sentBody(): Record<string, unknown> {
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

beforeEach(() => {
  bodies.length = 0;
});

describe('Anthropic gets a cache breakpoint on the system prompt', () => {
  beforeEach(() => useProvider('anthropic'));

  it('on a completion', async () => {
    await expect(
      generateCompletion({ prompt: 'hello', systemPrompt: SYSTEM, pii: PII })
    ).rejects.toThrow();

    expect(sentBody().system).toEqual([
      { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('on a structured call, where the schema tool renders ahead of it', async () => {
    await expect(
      generateStructuredObject({
        prompt: 'the fact',
        systemPrompt: SYSTEM,
        schema: z.object({ verdict: z.enum(['keep', 'drop']) }),
        pii: PII,
      })
    ).rejects.toThrow();

    expect(sentBody().system).toEqual([
      { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('sends no system block for an empty system prompt', async () => {
    await expect(
      generateCompletion({ prompt: 'hello', systemPrompt: '', pii: PII })
    ).rejects.toThrow();

    expect(sentBody().system).toBeUndefined();
  });
});

describe.each(['openai'] as const)('%s sends the same body as a plain generateText call', (name) => {
  beforeEach(() => useProvider(name));

  it('matches a plain-string system prompt byte for byte', async () => {
    await expect(
      generateCompletion({ prompt: 'hello', systemPrompt: SYSTEM, pii: PII })
    ).rejects.toThrow();
    const viaLlm = JSON.stringify(sentBody());

    bodies.length = 0;
    await expect(generateText({ model, system: SYSTEM, prompt: 'hello' })).rejects.toThrow();
    const plain = JSON.stringify(sentBody());

    expect(viaLlm).toBe(plain);
    expect(viaLlm).toContain(SYSTEM);
    expect(viaLlm).not.toMatch(/cache_?control/i);
  });
});
