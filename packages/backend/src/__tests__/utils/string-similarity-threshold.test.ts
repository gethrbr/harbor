import {
  findBestMatch,
  levenshteinSimilarity,
  lexicalCandidate,
  normalize,
  similarityAtLeast,
} from '@/lib/utils/string-similarity';

/**
 * `DEDUPE_LEXICAL_SHORTLIST`, `DEDUPE_LEXICAL_STRICT`, `CAPTURE_DEDUPE_SIMILARITY` and the
 * degenerate ends. The floors this function is actually called with, plus the two nobody calls it
 * with yet, because a threshold constant moves.
 */
const FLOORS = [0, 0.3, 0.5, 0.8, 0.85, 0.9, 0.95, 1];

function makeRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

const WORDS = [
  'always',
  'never',
  'prefer',
  'use',
  'avoid',
  'run',
  'the',
  'a',
  'linter',
  'migration',
  'typescript',
  'any',
  'type',
  'export',
  'function',
  'commit',
  'main',
  'branch',
  'test',
  'before',
  'after',
  'secrets',
  'env',
  'database',
  'prisma',
  'reset',
  'column',
  '2',
  '150',
  'tokens',
];

function randomSentence(random: () => number, maxWords: number): string {
  const count = 1 + Math.floor(random() * maxWords);
  const words: string[] = [];
  for (let i = 0; i < count; i++) {
    words.push(WORDS[Math.floor(random() * WORDS.length)]!);
  }
  return words.join(' ');
}

function mutate(random: () => number, text: string): string {
  if (text.length === 0) return 'x';
  const at = Math.floor(random() * text.length);
  const roll = random();
  if (roll < 0.34) return text.slice(0, at) + text.slice(at + 1);
  if (roll < 0.67) return text.slice(0, at) + 'q' + text.slice(at);
  return text.slice(0, at) + 'z' + text.slice(at + 1);
}

function assertAgrees(rawA: string, rawB: string, floor: number): void {
  const a = normalize(rawA);
  const b = normalize(rawB);
  const exact = levenshteinSimilarity(a, b);
  const fast = similarityAtLeast(
    lexicalCandidate(a),
    lexicalCandidate(b),
    floor
  );

  if (fast !== null) {
    expect(fast).toBe(exact);
  }
  if (exact >= floor) {
    expect(fast).not.toBeNull();
  }
}

describe('similarityAtLeast: agreement with levenshteinSimilarity', () => {
  it('agrees on 6,000 random sentence pairs across every floor in use', () => {
    const random = makeRandom(20260812);
    for (let i = 0; i < 6000; i++) {
      const a = randomSentence(random, 12);
      const b = randomSentence(random, 12);
      assertAgrees(a, b, FLOORS[i % FLOORS.length]!);
    }
  });

  it('agrees on near-miss pairs: one edit apart, where the bounds are tightest', () => {
    const random = makeRandom(777);
    for (let i = 0; i < 4000; i++) {
      const a = randomSentence(random, 14);
      let b = a;
      const edits = 1 + Math.floor(random() * 4);
      for (let e = 0; e < edits; e++) b = mutate(random, b);
      assertAgrees(a, b, FLOORS[i % FLOORS.length]!);
    }
  });

  it('agrees on pairs sharing an anagram: the case the character-count bound cannot decide', () => {
    const pairs: Array<[string, string]> = [
      ['never use any', 'any use never'],
      ['run the linter', 'linter the run'],
      ['a b c d e f g h', 'h g f e d c b a'],
    ];
    for (const [a, b] of pairs) {
      for (const floor of FLOORS) assertAgrees(a, b, floor);
    }
  });

  it('agrees on the degenerate inputs', () => {
    const edges: Array<[string, string]> = [
      ['', ''],
      ['', 'a'],
      ['a', ''],
      ['a', 'a'],
      ['a', 'b'],
      ['x'.repeat(400), 'x'.repeat(400)],
      ['x'.repeat(400), 'y'.repeat(400)],
      ['x'.repeat(400), 'x'.repeat(200)],
      ['NEVER commit directly to main!!', 'never commit directly to main'],
    ];
    for (const [a, b] of edges) {
      for (const floor of FLOORS) assertAgrees(a, b, floor);
    }
  });

  it('returns the identity score without touching the DP for equal strings', () => {
    const text = normalize('Always run the linter before committing.');
    expect(
      similarityAtLeast(lexicalCandidate(text), lexicalCandidate(text), 1)
    ).toBe(1);
  });

  it('prunes a pair whose lengths alone rule out the floor', () => {
    const short = lexicalCandidate('use pnpm');
    const long = lexicalCandidate(
      'use pnpm for every package in this monorepo and never npm install directly'
    );
    expect(similarityAtLeast(short, long, 0.5)).toBeNull();
    // …and the exact function agrees it was below the floor.
    expect(levenshteinSimilarity(short.text, long.text)).toBeLessThan(0.5);
  });

  it('prunes a same-length pair on character counts, where the length filter cannot', () => {
    const a = lexicalCandidate('aaaaaaaaaaaaaaaaaaaa');
    const b = lexicalCandidate('bbbbbbbbbbbbbbbbbbbb');
    expect(a.text.length).toBe(b.text.length);
    expect(similarityAtLeast(a, b, 0.5)).toBeNull();
    expect(levenshteinSimilarity(a.text, b.text)).toBe(0);
  });
});

describe('lexicalCandidate', () => {
  it('counts every character into some bucket, so the L1 bound stays valid', () => {
    const text = 'abc 123 ✅';
    const { counts } = lexicalCandidate(text);
    const total = counts.reduce((sum, n) => sum + n, 0);
    expect(total).toBe(text.length);
  });

  it('keeps un-normalized input in the catch-all bucket rather than dropping it', () => {
    const { counts } = lexicalCandidate('✅✅');
    expect(counts[37]).toBe(2);
  });
});

describe('findBestMatch: the same first match as the exact loop it replaced', () => {
  function exactFirstMatch(
    body: string,
    pool: Array<{ id: string; body: string }>,
    threshold: number
  ): { id: string; body: string } | null {
    const normalizedBody = normalize(body);
    for (const atom of pool) {
      if (
        levenshteinSimilarity(normalizedBody, normalize(atom.body)) >= threshold
      ) {
        return atom;
      }
    }
    return null;
  }

  it('agrees on 1,500 captures against pools seeded with near copies', () => {
    const random = makeRandom(20261001);
    for (let i = 0; i < 1500; i++) {
      const body = randomSentence(random, 14);
      const pool = Array.from({ length: 12 }, (_, n) => ({
        id: `atom_${n}`,
        body:
          random() < 0.3
            ? mutate(random, mutate(random, body))
            : randomSentence(random, 14),
      }));
      const threshold = FLOORS[i % FLOORS.length]!;
      expect(findBestMatch(body, pool, threshold)).toEqual(
        exactFirstMatch(body, pool, threshold)
      );
    }
  });

  it('keeps pool order: the first atom over the line wins, not the closest', () => {
    const pool = [
      { id: 'near', body: 'always run the migrations before a deploy' },
      { id: 'exact', body: 'always run the migrations before deploy' },
    ];
    expect(
      findBestMatch('always run the migrations before deploy', pool, 0.8)?.id
    ).toBe('near');
  });
});
