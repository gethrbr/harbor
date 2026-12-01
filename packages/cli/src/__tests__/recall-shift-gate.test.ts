import { describe, expect, it } from 'vitest';

// @ts-expect-error: untyped `.mjs`, deliberate (see `toolcontext-gate.test.ts`).
import { EMPTY_ASK_TOKEN_CAP, MIN_SHIFT_NEW_TOKENS, askedAndEmpty, buildRecallQuery, commitSignature, evaluateShift, foldEmptyAsk } from '../../hooks/_recall.mjs';

/** The tokens the hook would actually send for `text`. */
function tokensFor(text: string): string[] {
  const query = buildRecallQuery({ text }) as { tokens: string[] } | null;
  return query ? query.tokens : [];
}

describe('evaluateShift threshold', () => {
  it('does not fire on one new word inside an otherwise covered sentence', () => {
    const signature = commitSignature([], tokensFor('how do we deploy the backend'));
    expect(evaluateShift(signature, tokensFor('the backend deploy but with redis')).shift).toBe(
      false
    );
  });

  it('fires on a genuine move to a new subject', () => {
    const signature = commitSignature([], tokensFor('how do we deploy the backend'));
    expect(evaluateShift(signature, tokensFor('what about kafka consumer lag')).shift).toBe(true);
  });

  it('fires on a bare task key', () => {
    const signature = commitSignature([], tokensFor('how do we deploy the backend'));
    const result = evaluateShift(signature, tokensFor('ENG-381'));
    expect(result.newTokens.length).toBeGreaterThanOrEqual(MIN_SHIFT_NEW_TOKENS);
    expect(result.shift).toBe(true);
  });

  it('fires on an unseeded signature, so a session never starts silent', () => {
    expect(evaluateShift([], tokensFor('how do we deploy the backend')).shift).toBe(true);
  });
});

describe('known-empty cache', () => {
  it('suppresses a re-ask whose every new token already came back empty', () => {
    const emptyAsk = foldEmptyAsk([], tokensFor('kafka consumer lag'));
    const { newTokens } = evaluateShift([], tokensFor('kafka lag'));
    expect(askedAndEmpty(newTokens, emptyAsk)).toBe(true);
  });

  it('does not suppress when one new token is outside the empty set', () => {
    const emptyAsk = foldEmptyAsk([], tokensFor('kafka consumer lag'));
    const { newTokens } = evaluateShift([], tokensFor('kafka lag under prisma migrations'));
    expect(askedAndEmpty(newTokens, emptyAsk)).toBe(false);
  });

  it('is inert on a session that has never seen an empty bundle', () => {
    const { newTokens } = evaluateShift([], tokensFor('kafka consumer lag'));
    expect(askedAndEmpty(newTokens, [])).toBe(false);
    expect(askedAndEmpty(newTokens, undefined)).toBe(false);
  });

  it('evicts oldest-first past the cap rather than growing without bound', () => {
    let emptyAsk: string[] = [];
    for (let i = 0; i < EMPTY_ASK_TOKEN_CAP + 25; i += 1) {
      emptyAsk = foldEmptyAsk(emptyAsk, [`tok${i}`]) as string[];
    }
    expect(emptyAsk).toHaveLength(EMPTY_ASK_TOKEN_CAP);
    expect(emptyAsk).not.toContain('tok0');
    expect(emptyAsk).toContain(`tok${EMPTY_ASK_TOKEN_CAP + 24}`);
  });
});
