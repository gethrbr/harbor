/**
 * The posture type itself: the constructors, and the two halves of the round
 * trip the chokepoints call.
 *
 * `llm-pii-chokepoint.test.ts` proves `llm.ts` honours these. This file proves
 * the primitives it honours them WITH, including the one rule that is enforced
 * at runtime rather than by the type: an attestation must carry a reason.
 */
import { PIIMaskingContext } from '../pii-masking.js';
import {
  attestNoThirdPartyText,
  maskEmbeddingInput,
  maskIdentifiers,
  maskOptionalPrompt,
  maskPrompt,
  maskWith,
  unmaskResult,
  unmaskResultObject,
} from '../pii-posture.js';

function ctx(): PIIMaskingContext {
  const c = new PIIMaskingContext();
  c.registerPerson('u_1', 'Dana Kaplan', 'dana@acme.dev');
  return c;
}

describe('attestNoThirdPartyText', () => {
  it('carries the claim and the reason', () => {
    const posture = attestNoThirdPartyText('classifies our own enum values');
    expect(posture).toEqual({
      posture: 'attested',
      claim: 'no-third-party-text',
      why: 'classifies our own enum values',
    });
  });

  it.each(['', '   ', '\n\t'])('rejects a blank reason (%j)', (why) => {
    expect(() => attestNoThirdPartyText(why)).toThrow(/requires a reason/);
  });
});

describe('maskWith / maskIdentifiers', () => {
  it('maskWith carries the context so the chokepoint can run the round trip', () => {
    const context = ctx();
    expect(maskWith(context)).toEqual({ posture: 'mask', context });
  });

  it('maskIdentifiers carries no context - the embedding arm has no map', () => {
    expect(maskIdentifiers()).toEqual({ posture: 'mask-identifiers' });
  });
});

describe('maskPrompt / unmaskResult', () => {
  it('is a round trip under the mask posture', () => {
    const pii = maskWith(ctx());
    const raw = 'Dana Kaplan escalated to jane.doe@client.com';

    const masked = maskPrompt(pii, raw);
    expect(masked).not.toContain('Dana Kaplan');
    expect(masked).not.toContain('jane.doe@client.com');
    expect(unmaskResult(pii, masked)).toBe(raw);
  });

  it('is the identity under the attested posture', () => {
    const pii = attestNoThirdPartyText('fixed strings');
    const raw = 'Dana Kaplan escalated to jane.doe@client.com';
    expect(maskPrompt(pii, raw)).toBe(raw);
    expect(unmaskResult(pii, raw)).toBe(raw);
  });

  it('leaves an absent systemPrompt absent rather than minting an empty one', () => {
    expect(maskOptionalPrompt(maskWith(ctx()), undefined)).toBeUndefined();
  });
});

describe('unmaskResultObject', () => {
  it('reaches every string leaf and leaves other types alone', () => {
    const pii = maskWith(ctx());
    maskPrompt(pii, 'jane.doe@client.com');

    expect(
      unmaskResultObject(pii, {
        body: 'ask client_a@external.local',
        by: 'Person A',
        score: 0.5,
        ok: true,
        missing: null,
        tags: ['owner:Person A'],
      })
    ).toEqual({
      body: 'ask jane.doe@client.com',
      by: 'Dana Kaplan',
      score: 0.5,
      ok: true,
      missing: null,
      tags: ['owner:Dana Kaplan'],
    });
  });

  it('passes a Date through instead of flattening it to {}', () => {
    const pii = maskWith(ctx());
    const at = new Date('2026-09-01T00:00:00.000Z');

    const out = unmaskResultObject(pii, { at }) as { at: Date };

    expect(out.at).toBeInstanceOf(Date);
    expect(out.at.toISOString()).toBe('2026-09-01T00:00:00.000Z');
  });
});

describe('maskEmbeddingInput', () => {
  /**
   * DP6 in one assertion. The type tokens are deterministic, so an atom and a
   * query written a week apart mask to the same string and their vectors stay
   * comparable. Enumerated pseudonyms would not: they are minted per request,
   * so the same person embeds under a different token every time and retrieval
   * degrades with nothing to point at.
   */
  it('is deterministic across calls, unlike an enumerated pseudonym', () => {
    const pii = maskIdentifiers();
    const atom = maskEmbeddingInput(pii, 'Owner is jane.doe@client.com');
    const query = maskEmbeddingInput(pii, 'who owns jane.doe@client.com');

    expect(atom).toBe('Owner is <email>');
    expect(query).toBe('who owns <email>');
    expect(maskEmbeddingInput(maskIdentifiers(), 'Owner is jane.doe@client.com')).toBe(
      atom
    );
  });

  it('leaves infrastructure knowledge intact', () => {
    const runbook = 'Resolver 8.8.8.8, metadata 169.254.169.254, page alerts@gethrbr.com.';
    expect(maskEmbeddingInput(maskIdentifiers(), runbook)).toBe(runbook);
  });

  it('is the identity under the attested posture', () => {
    const pii = attestNoThirdPartyText('atom ids only');
    expect(maskEmbeddingInput(pii, 'jane.doe@client.com')).toBe(
      'jane.doe@client.com'
    );
  });
});
