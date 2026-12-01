/**
 * The review a document's drafts get
 * before Review. The reader is a model; here it is a function answering from
 * the prompt, so what is tested is what it is shown and what is done with its
 * answer.
 */
import { createHash } from 'node:crypto';

import type { ExtractedKnowledgeItem } from '@/lib/kg/knowledge-extraction-contract';
import { extractRules } from '@/lib/knowledge/extract-rules';
import {
  type DraftReviewAnswer,
  REVIEW_BATCH,
  reviewDrafts,
  withVectorCache,
} from '@/lib/knowledge/review-drafts';

const draft = (body: string, sourceQuote = body): ExtractedKnowledgeItem => ({
  body,
  kind: 'CONVENTION',
  category: 'WORKFLOW',
  sourceQuote,
  confidence: 0.8,
});

type Verdict = DraftReviewAnswer['verdicts'][number]['verdict'];

/** A reader that answers by draft body, and keeps what it is not told about. */
const reader =
  (verdicts: Record<string, Verdict>) =>
  async ({ prompt }: { prompt: string }): Promise<DraftReviewAnswer> => ({
    verdicts: [...prompt.matchAll(/^Draft (\d+): (.*)$/gm)].map(
      ([, n, body]) => ({ n: Number(n), verdict: verdicts[body] ?? 'KEEP' })
    ),
  });

/** One axis per topic, so "nearest in meaning" is a choice the test makes. */
const TOPICS = ['deploy', 'refund', 'logging', 'heading'];
const embedByTopic = async (texts: string[]): Promise<number[][]> =>
  texts.map((text) =>
    TOPICS.map((topic) => (text.toLowerCase().includes(topic) ? 1 : 0))
  );

describe('reviewDrafts', () => {
  it('keeps what the reader keeps, in order, and says why the rest went', async () => {
    const result = await reviewDrafts({
      drafts: [
        draft('Deploy from master only'),
        draft('Heading: ten connectors'),
        draft('Refunds over $500 need two approvers'),
      ],
      text: 'Deploy from master only. Heading: ten connectors. Refunds over $500 need two approvers.',
      name: 'Handbook',
      known: [],
      review: reader({ 'Heading: ten connectors': 'HEADING' }),
    });

    expect(result.kept.map((item) => item.body)).toEqual([
      'Deploy from master only',
      'Refunds over $500 need two approvers',
    ]);
    expect(result.dropped).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ body: 'Heading: ten connectors' }),
        reason: 'HEADING',
      }),
    ]);
  });

  it('shows each draft its nearest rule by meaning, and the lines around its quote', async () => {
    const review = jest.fn(reader({}));

    await reviewDrafts({
      drafts: [
        draft('Ship deploys from master', 'only master is deployed'),
        draft('Logging is in UTC'),
      ],
      text: 'Our release rules. Only master is deployed, on weekdays. Logging is in UTC.',
      name: 'Handbook',
      known: ['A refund needs a receipt', 'Never deploy a branch'],
      embed: embedByTopic,
      review,
    });

    const prompt = review.mock.calls[0][0].prompt;
    expect(prompt).toContain('Document: Handbook');
    expect(prompt).toContain(
      'Draft 1: Ship deploys from master\nQuote: "only master is deployed"\nAround the quote: "our release rules. only master is deployed, on weekdays.'
    );
    expect(prompt).toContain('Nearest existing rule: "Never deploy a branch"');
    // Nothing known is about logging: no rule is shown rather than a far one.
    expect(prompt).toContain(
      'Draft 2: Logging is in UTC\nQuote: "Logging is in UTC"'
    );
    expect(prompt).toMatch(/Draft 2:[\s\S]*Nearest existing rule: none close/);
  });

  it('compares a later batch with the drafts an earlier batch kept, never with one it dropped', async () => {
    const fillers = Array.from({ length: REVIEW_BATCH - 2 }, (_, i) =>
      draft(`Filler ${i}`)
    );
    const review = jest.fn(
      reader({ 'Heading: our deploy and refund rules': 'HEADING' })
    );

    await reviewDrafts({
      drafts: [
        draft('Deploy from master only'),
        draft('Heading: our deploy and refund rules'),
        ...fillers,
        // Batch 2: one is like a kept draft, one is like only the dropped one.
        draft('Master is the only deploy branch'),
        draft('Heading words again'),
      ],
      text: '',
      name: 'Handbook',
      known: [],
      embed: embedByTopic,
      review,
    });

    expect(review).toHaveBeenCalledTimes(2);
    const second = review.mock.calls[1][0].prompt;
    expect(second).toContain(
      'Draft 1: Master is the only deploy branch\nQuote: "Master is the only deploy branch"\nAround the quote: ""\nNearest existing rule: "Deploy from master only"'
    );
    expect(second).toMatch(
      /Draft 2: Heading words again[\s\S]*Nearest existing rule: none close/
    );
  });

  it('fails open: a failed call keeps its drafts and says why', async () => {
    const result = await reviewDrafts({
      drafts: [draft('Deploy from master only')],
      text: '',
      name: 'Handbook',
      known: [],
      review: async () => {
        throw new Error('overloaded');
      },
    });

    expect(result.kept).toHaveLength(1);
    expect(result.failedBatches).toBe(1);
    expect(result.errors).toEqual(['review: overloaded']);
  });

  it('keeps a draft the reader gave no verdict, and takes the first of two', async () => {
    const result = await reviewDrafts({
      drafts: [draft('One rule'), draft('Another rule')],
      text: '',
      name: 'Handbook',
      known: [],
      review: async () => ({
        verdicts: [
          { n: 2, verdict: 'SLOGAN' },
          { n: 2, verdict: 'KEEP' },
        ],
      }),
    });

    expect(result.kept.map((item) => item.body)).toEqual(['One rule']);
    expect(result.dropped.map((drop) => drop.reason)).toEqual(['SLOGAN']);
  });

  it('reviews without a nearest rule when the embeddings fail', async () => {
    const review = jest.fn(reader({}));

    const result = await reviewDrafts({
      drafts: [draft('Deploy from master only')],
      text: '',
      name: 'Handbook',
      known: ['Never deploy a branch'],
      embed: async () => {
        throw new Error('timeout');
      },
      review,
    });

    expect(result.embedded).toBe(false);
    expect(result.errors).toEqual(['embeddings: timeout']);
    expect(review.mock.calls[0][0].prompt).toContain(
      'Nearest existing rule: none close'
    );
  });
});

describe('withVectorCache', () => {
  it('embeds each text once per prefix, in chunks, and keeps no failed embed', async () => {
    const embed = jest.fn(async (texts: string[]) =>
      texts.map((text) => (text === 'fails' ? [] : [text.length]))
    );
    const cache = new Map<string, number[]>();
    const texts = Array.from({ length: 70 }, (_, i) => `rule ${i}`);

    const first = withVectorCache(embed, cache, 'ws_1:');
    await first([...texts, 'fails']);
    // 71 texts: one chunk of 64, one of 7.
    expect(embed.mock.calls.map(([chunk]) => chunk.length)).toEqual([64, 7]);

    embed.mockClear();
    expect(await first(['rule 3', 'fails'])).toEqual([[6], []]);
    // Only the failed one is asked again.
    expect(embed.mock.calls).toEqual([[['fails']]]);

    // Another workspace never reads this one's vectors.
    embed.mockClear();
    await withVectorCache(embed, cache, 'ws_2:')(['rule 3']);
    expect(embed.mock.calls).toEqual([[['rule 3']]]);
  });

  it('lets the oldest go past its capacity', async () => {
    const cache = new Map<string, number[]>();
    const embed = withVectorCache(
      async (texts) => texts.map(() => [1]),
      cache,
      '',
      2
    );

    await embed(['a', 'b', 'c']);

    expect([...cache.keys()]).toEqual(['b', 'c']);
  });
});

describe('extractRules with the review', () => {
  it('reviews before the budget, so the budget is spent on drafts worth reading', async () => {
    // 25 drafts, a budget of 20: the reader drops the first 5.
    // Bodies far apart in wording, so the wording check keeps all 25.
    const items = Array.from({ length: 25 }, (_, i) =>
      draft(`Rule ${createHash('md5').update(String(i)).digest('hex')}`)
    );
    const text = items.map((item) => item.sourceQuote).join('. ');

    const result = await extractRules({
      text,
      name: 'Handbook',
      generate: async () => items,
      loadKnownBodies: async () => [],
      review: {
        review: reader(
          Object.fromEntries(
            items.slice(0, 5).map((item) => [item.body, 'FRAGMENT' as const])
          )
        ),
      },
    });

    expect(result.rules).toHaveLength(20);
    expect(result.rules[0].body).toBe(items[5].body);
    expect(result.review?.dropped).toHaveLength(5);
  });
});
