// What a model's tokens cost, in US dollars per million, so `harbor thread` can put an
// estimate next to a chat's token counts. Every figure is an estimate: list prices at
// the standard tier, no batch, fast mode, long-context, regional or plan discounts, and
// a subscription (Claude Max, ChatGPT plans) is not billed per token at all.
//
// Prices as of 2026-12-11. Sources:
// - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing (input and
//   output per model; cache reads 0.1x input except where listed; cache writes 1.25x
//   input for the 5-minute cache, 2x for the 1-hour cache), as of 2026-11-03.
// - OpenAI: https://developers.openai.com/api/docs/pricing (standard tier, short
//   context), read 2026-12-11. OpenAI bills no extra for writing its cache, so a cache
//   write is priced as input.
// A model not listed here gets tokens only, never a guessed price.

/** One model's prices, US dollars per million tokens. */
export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  /** Writing the 5-minute cache (Anthropic), or any cache write (OpenAI). */
  readonly cacheWrite: number;
  /** Writing the 1-hour cache (Anthropic). Equal to `cacheWrite` where there is no such cache. */
  readonly cacheWrite1h: number;
}

/** The date the table below was last checked against its sources. */
export const PRICES_AS_OF = '2026-12-11';

function anthropic(input: number, output: number, cacheRead = input * 0.1): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input * 1.25, cacheWrite1h: input * 2 };
}

function openai(input: number, cachedInput: number, output: number): ModelPrice {
  return { input, output, cacheRead: cachedInput, cacheWrite: input, cacheWrite1h: input };
}

const PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': anthropic(8, 40, 0.2),
  'claude-mythos-5-2': anthropic(8, 40, 0.2),
  'claude-fable-5-1': anthropic(10, 50, 0.25),
  'claude-mythos-5-1': anthropic(10, 50, 0.25),
  'claude-fable-5': anthropic(10, 50, 1),
  'claude-opus-5-5': anthropic(4, 20, 0.2),
  'claude-opus-5': anthropic(5, 25),
  'claude-opus-4-8': anthropic(5, 25),
  'claude-opus-4-7': anthropic(5, 25),
  'claude-opus-4-6': anthropic(5, 25),
  'claude-sonnet-5-5': anthropic(2, 10, 0.1),
  'claude-sonnet-5': anthropic(2, 10),
  'claude-sonnet-4-6': anthropic(3, 15),
  // Up to 100K-token prompts; longer ones cost more, so a long chat is underestimated.
  'claude-haiku-5-5': anthropic(0.1, 0.5),
  'claude-haiku-4-5': anthropic(1, 5),
  'gpt-6.2-astra': openai(8, 0.4, 40),
  'gpt-6.2-sol': openai(2, 0.1, 10),
  'gpt-6-astra': openai(10, 1, 50),
  'gpt-6.1-sol': openai(2, 0.1, 10),
  'gpt-6.1-terra': openai(1, 0.05, 5),
  'gpt-6-luna': openai(0.1, 0.01, 0.5),
  'gpt-6-sol': openai(2, 0.2, 10),
  'gpt-5.6-sol': openai(5, 0.5, 30),
  'gpt-5.6-terra': openai(2, 0.2, 12),
  'gpt-5.6-luna': openai(0.2, 0.02, 1.2),
  'gpt-5.5': openai(5, 0.5, 30),
  'gpt-5.4': openai(2.5, 0.25, 15),
  'gpt-5.4-mini': openai(0.75, 0.075, 4.5),
  'gpt-5.4-nano': openai(0.2, 0.02, 1.25),
  'gpt-5.3-codex': openai(1.75, 0.175, 14),
  'gpt-5.2': openai(1.75, 0.175, 14),
  'gpt-5.1': openai(1.25, 0.125, 10),
};

/**
 * The prices for a model id as an agent wrote it, or null when the table has none. A
 * dated snapshot (`claude-haiku-4-5-20251001`) takes its family's price; nothing else
 * is guessed, so `claude-opus-5-5-fast` or an unknown id gets null.
 */
export function modelPrice(model: string | null): ModelPrice | null {
  if (model === null) return null;
  const id = model.trim().toLowerCase();
  const exact = PRICES[id];
  if (exact !== undefined) return exact;
  const dated = /^(.+)-\d{8}$/.exec(id);
  return dated?.[1] !== undefined ? (PRICES[dated[1]] ?? null) : null;
}
