/**
 * The local edition's model: `embedText` and
 * `embedTexts` named with `LOCAL_EMBEDDING_MODEL` run on this machine, never
 * reach a provider, write no usage row, and keep the batch contract
 * (index-aligned, deduped, masked like a provider call).
 */
import { jest } from '@jest/globals';

const embedMany = jest.fn<() => Promise<never>>();
const embed = jest.fn<() => Promise<never>>();
const embedLocally = jest.fn<(texts: readonly string[]) => Promise<number[][]>>();

jest.mock('ai', () => ({
  embed: () => embed(),
  embedMany: () => embedMany(),
  cosineSimilarity: () => 0,
}));

jest.mock('../provider-registry.js', () => ({
  getEmbeddingModel: () => {
    throw new Error('a provider was asked for an embedding model');
  },
}));


jest.mock('../local-embeddings.js', () => ({
  LOCAL_EMBEDDING_MODEL: 'local/all-MiniLM-L6-v2',
  isLocalEmbeddingModel: (model: string | undefined) => model === 'local/all-MiniLM-L6-v2',
  embedLocally: (texts: readonly string[]) => embedLocally(texts),
}));

import { embedText, embedTexts } from '../embeddings.js';
import { maskIdentifiers } from '../pii-posture.js';

const LOCAL = 'local/all-MiniLM-L6-v2';
const PII = maskIdentifiers();
const meter = { workspaceId: 'ws-1', userId: 'u-1', feature: 'kg_embed_write' } as never;

beforeEach(() => {
  embedLocally.mockReset();
  embedLocally.mockImplementation(async (texts) => texts.map((text) => [text.length, 1]));
  embed.mockReset();
  embedMany.mockReset();
});

describe('the local embedding model', () => {
  it('embeds one text on this machine, with no provider and no usage row', async () => {
    expect(await embedText('run the release script with --dry-run', { model: LOCAL, pii: PII, meter: meter })).toEqual([37, 1]);
    expect(embed).not.toHaveBeenCalled();
  });

  it('keeps a batch index-aligned, sends each distinct text once, and blanks become a space', async () => {
    const out = await embedTexts(['ab', 'abc', 'ab', ''], { model: LOCAL, pii: PII, meter: meter });
    expect(out).toEqual([[2, 1], [3, 1], [2, 1], [1, 1]]);
    expect(embedLocally).toHaveBeenCalledTimes(1);
    expect(embedLocally.mock.calls[0]![0]).toEqual(['ab', 'abc', ' ']);
    expect(embedMany).not.toHaveBeenCalled();
  });

  it('runs a backfill in batches of 32', async () => {
    const texts = Array.from({ length: 70 }, (_, i) => `rule ${i}`);
    const out = await embedTexts(texts, { model: LOCAL, pii: PII });
    expect(out).toHaveLength(70);
    expect(embedLocally.mock.calls.map((call) => call[0].length)).toEqual([32, 32, 6]);
  });

  it('masks an address the same way the cloud does, so a rule and a later query share one space', async () => {
    await embedText('mail dana@example.com about the release', { model: LOCAL, pii: PII });
    expect(embedLocally.mock.calls[0]![0][0]).not.toContain('dana@example.com');
  });

  it('throws when the model cannot run, which every caller degrades from', async () => {
    embedLocally.mockRejectedValueOnce(new Error('no model here'));
    await expect(embedText('x', { model: LOCAL, pii: PII })).rejects.toThrow('no model here');
  });
});
