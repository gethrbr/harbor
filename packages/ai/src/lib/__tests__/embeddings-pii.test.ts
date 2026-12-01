import { jest } from '@jest/globals';

interface EmbedManyResult {
  embeddings: number[][];
  usage: { tokens: number };
}
interface EmbedResult {
  embedding: number[];
  usage: { tokens: number };
}

const embedMany =
  jest.fn<(args: { values: string[] }) => Promise<EmbedManyResult>>();
const embed = jest.fn<(args: { value: string }) => Promise<EmbedResult>>();

jest.mock('ai', () => ({
  embed: (args: { value: string }) => embed(args),
  embedMany: (args: { values: string[] }) => embedMany(args),
  cosineSimilarity: () => 0,
}));

jest.mock('../provider-registry.js', () => ({
  getEmbeddingModel: () => ({ id: 'text-embedding-3-small' }),
}));

import { embedText, embedTexts } from '../embeddings.js';
import { attestNoThirdPartyText, maskIdentifiers } from '../pii-posture.js';

const PII = maskIdentifiers();

function vectors(n: number): EmbedManyResult {
  return {
    embeddings: Array.from({ length: n }, (_, i) => [i, i, i]),
    usage: { tokens: n },
  };
}

/** The values `embedMany` actually received. */
function valuesSent(): string[] {
  expect(embedMany).toHaveBeenCalledTimes(1);
  return embedMany.mock.calls[0]![0].values;
}

beforeEach(() => {
  embedMany.mockReset();
  embed.mockReset();
});

describe('what reaches the embedding provider', () => {
  it('collapses a client address to a type token', async () => {
    embedMany.mockResolvedValue(vectors(1));

    await embedTexts(['Escalate invoices to jane.doe@client.com'], { pii: PII });

    expect(valuesSent()).toEqual(['Escalate invoices to <email>']);
  });

  it('masks the single-text path too - embedText is not exempt', async () => {
    embed.mockResolvedValue({ embedding: [1], usage: { tokens: 1 } });

    await embedText('Callback 415-555-0142 for the client', { pii: PII });

    expect(embed.mock.calls[0]![0].value).toBe('Callback <phone> for the client');
  });

  it('sends verbatim when the call attests', async () => {
    embedMany.mockResolvedValue(vectors(1));

    await embedTexts(['jane.doe@client.com'], {
      pii: attestNoThirdPartyText('fixture text, no client data'),
    });

    expect(valuesSent()).toEqual(['jane.doe@client.com']);
  });

  /**
   * The golden negative set again, at the vendor that cannot be corrected
   * afterwards. A brain whose vectors were built from `<ip>` instead of
   * `8.8.8.8` has silently lost the ability to retrieve its own DNS runbook.
   */
  it('leaves the eight measured infrastructure strings intact', async () => {
    embedMany.mockResolvedValue(vectors(8));
    const runbook = [
      'Set the resolver to 8.8.8.8 before failing over.',
      'Block 169.254.169.254 at the egress proxy.',
      'The metadata endpoint 169.254.169.254 must never be reachable.',
      'Bounces route to alerts@gethrbr.com via SES.',
      'Health checks hit 127.0.0.1 on the sidecar port.',
      'Use 192.168.1.1 as the gateway in the sample config.',
      'Escalate to support@gethrbr.com during business hours.',
      'TEST-NET addresses like 203.0.113.5 are safe in examples.',
    ];

    await embedTexts(runbook, { pii: PII });

    expect(valuesSent()).toEqual(runbook);
  });
});

describe('masking and the intra-batch dedupe', () => {
  it('dedupes on the MASKED value, so two lines differing only by a client address are one call', async () => {
    embedMany.mockResolvedValue(vectors(1));

    await embedTexts(
      ['Contact was jane.doe@client.com', 'Contact was bob@other-client.com'],
      { pii: PII }
    );

    expect(valuesSent()).toEqual(['Contact was <email>']);
  });

  it('still returns one vector per INPUT after masking merged two of them', async () => {
    embedMany.mockResolvedValue({ embeddings: [[7, 7, 7]], usage: { tokens: 1 } });

    const out = await embedTexts(
      ['Contact was jane.doe@client.com', 'Contact was bob@other-client.com'],
      { pii: PII }
    );

    expect(out).toEqual([
      [7, 7, 7],
      [7, 7, 7],
    ]);
  });
});

describe('the read and write halves agree', () => {
  it('an atom body and a query mentioning the same person mask identically', async () => {
    embedMany.mockResolvedValue(vectors(1));
    await embedTexts(['jane.doe@client.com owns invoices'], { pii: PII });
    const atomValue = valuesSent()[0];

    embedMany.mockReset();
    embed.mockResolvedValue({ embedding: [1], usage: { tokens: 1 } });
    await embedText('jane.doe@client.com owns invoices', { pii: PII });

    expect(embed.mock.calls[0]![0].value).toBe(atomValue);
  });
});
