// The embedding model each edition stores vectors under:
// the hosted edition's OpenAI model, unchanged, and the local edition's on-machine
// model, which must be the very id the AI package routes to its local embedder.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type EmbeddingModelModule = typeof import('@/lib/kg/embedding-model');

async function moduleFor(
  edition: string | undefined
): Promise<EmbeddingModelModule> {
  const before = process.env.HARBOR_EDITION;
  if (edition === undefined) delete process.env.HARBOR_EDITION;
  else process.env.HARBOR_EDITION = edition;
  try {
    let loaded: EmbeddingModelModule | undefined;
    await jest.isolateModulesAsync(async () => {
      loaded = await import('@/lib/kg/embedding-model');
    });
    if (!loaded) throw new Error('embedding-model did not load');
    return loaded;
  } finally {
    if (before === undefined) delete process.env.HARBOR_EDITION;
    else process.env.HARBOR_EDITION = before;
  }
}

async function modelFor(edition: string | undefined): Promise<string> {
  return (await moduleFor(edition)).KG_EMBEDDING_MODEL;
}

describe('default cosine bars', () => {
  it('keep the cloud on the bars tuned for OpenAI vectors', async () => {
    const cloud = await moduleFor(undefined);
    expect(cloud.KG_DEFAULT_COSINE_FLOOR).toBe(0.4);
    expect(cloud.KG_DEFAULT_FUSION_COSINE_MIN).toBe(0.35);
  });

  it('read the local model at its own, lower bar, since MiniLM scores the same pair lower', async () => {
    const local = await moduleFor('local');
    expect(local.KG_DEFAULT_COSINE_FLOOR).toBe(0.32);
    expect(local.KG_DEFAULT_FUSION_COSINE_MIN).toBe(0.32);
  });
});

describe('kgDefaultCosineBarFor', () => {
  it('leaves the cloud bars alone at every brain size', async () => {
    const cloud = await moduleFor(undefined);
    for (const rules of [undefined, 1, 25, 121, 375, 5000]) {
      expect(cloud.kgDefaultCosineBarFor(0.4, rules)).toBe(0.4);
      expect(cloud.kgDefaultCosineBarFor(0.35, rules)).toBe(0.35);
    }
  });

  it('keeps the local bar on a full brain and when the count is unknown', async () => {
    const local = await moduleFor('local');
    expect(local.kgDefaultCosineBarFor(0.32, undefined)).toBe(0.32);
    expect(local.kgDefaultCosineBarFor(0.32, 375)).toBe(0.32);
    expect(local.kgDefaultCosineBarFor(0.32, 5000)).toBe(0.32);
  });

  it('lowers the local bar on a smaller brain, where unrelated rules top out lower', async () => {
    const local = await moduleFor('local');
    expect(local.kgDefaultCosineBarFor(0.32, 121)).toBeCloseTo(0.2838, 3);
    expect(local.kgDefaultCosineBarFor(0.32, 25)).toBeCloseTo(0.2333, 3);
    const bars = [374, 250, 121, 50, 25, 10, 5].map((rules) =>
      local.kgDefaultCosineBarFor(0.32, rules)
    );
    for (let i = 1; i < bars.length; i++)
      expect(bars[i]).toBeLessThan(bars[i - 1]);
  });

  it('holds the bar of the smallest measured brain below it', async () => {
    const local = await moduleFor('local');
    const atFive = local.kgDefaultCosineBarFor(0.32, 5);
    expect(local.kgDefaultCosineBarFor(0.32, 1)).toBe(atFive);
    expect(local.kgDefaultCosineBarFor(0.32, 0)).toBe(atFive);
  });
});

describe('KG_EMBEDDING_MODEL', () => {
  it('is OpenAI text-embedding-3-small in the hosted edition', async () => {
    expect(await modelFor(undefined)).toBe('text-embedding-3-small');
    expect(await modelFor('cloud')).toBe('text-embedding-3-small');
  });

  it("is the AI package's local model in the local edition, so it never needs a key", async () => {
    const source = readFileSync(
      join(
        __dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        'ai',
        'src',
        'lib',
        'local-embeddings.ts'
      ),
      'utf8'
    );
    const literal = /export const LOCAL_EMBEDDING_MODEL = '([^']+)'/.exec(
      source
    )?.[1];
    expect(literal).toBeDefined();
    expect(await modelFor('local')).toBe(literal);
  });
});
