jest.mock('@/lib/utils/db', () => ({
  prisma: {
    integrationUserMapping: { findMany: jest.fn().mockResolvedValue([]) },
    workspaceMember: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const VECTORS = new Map<string, number[]>();
const embedTextsMock = jest.fn((texts: string[]) =>
  Promise.resolve(texts.map((t) => VECTORS.get(t) ?? [0, 1]))
);
jest.mock('@harbor/ai', () => ({
  ...jest.requireActual('@harbor/ai'),
  __esModule: true,
  embedTexts: (texts: string[]) => embedTextsMock(texts),
  cosineSimilarity: (a: number[], b: number[]) => {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      dot += (a[i] ?? 0) * (b[i] ?? 0);
      na += (a[i] ?? 0) ** 2;
      nb += (b[i] ?? 0) ** 2;
    }
    return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
  },
}));

import { ContextScopeLevel, ConventionCategory } from '@prisma/client';

import { ContradictionService } from '@/services/contradiction.service';

interface PoolRow {
  id: string;
  body: string;
  category: ConventionCategory;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
}

interface Scored {
  id: string;
  kind: string;
}

const CHALLENGER = 'Feature gates in this repository fail open by design.';

function row(id: string, body: string): PoolRow {
  return {
    id,
    body,
    category: ConventionCategory.OTHER,
    scopeLevel: ContextScopeLevel.WORKSPACE,
    spaceId: null,
  };
}

function score(pool: PoolRow[]): Promise<Scored[]> {
  return (
    new ContradictionService() as unknown as {
      scoreSemanticPool: (
        actives: readonly PoolRow[],
        trimmedBody: string
      ) => Promise<Scored[]>;
    }
  ).scoreSemanticPool(pool, CHALLENGER);
}

describe('scoreSemanticPool when the shared embedding cache overflows', () => {
  it('still scores a rule whose vector was evicted before the scoring loop', async () => {
    VECTORS.set(CHALLENGER, [1, 0]);
    // The near-duplicate goes FIRST, so it is the oldest entry this call writes
    // and the first one FIFO evicts once the pool passes the 5,000 cap.
    const nearDuplicate = row(
      'conv_target',
      'Every feature gate fails closed.'
    );
    VECTORS.set(nearDuplicate.body, [0.99, Math.sqrt(1 - 0.99 * 0.99)]);
    const filler = Array.from({ length: 5_000 }, (_, i) =>
      row(`conv_filler_${i}`, `Unrelated rule number ${i}.`)
    );

    const out = await score([nearDuplicate, ...filler]);

    expect(out.map((c) => c.id)).toEqual(['conv_target']);
    expect(out[0]?.kind).toBe('SEMANTIC');
  });
});
