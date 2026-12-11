/**
 * Prose atom vectors: the write embed and its retry row, the query embed with
 * its cache and deadline, cosine scoring, and the backfills over the workspace
 * and its spaces. The model calls are the shared `@harbor/ai` mock, steered per
 * test; the graph runs on a real folder store and a real Postgres workspace.
 */

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { cosineSimilarity, embedText, embedTexts } from '@harbor/ai';
import { ContextOutboxKind } from '@prisma/client';

import {
  KG_EMBEDDING_MODEL,
  KG_QUERY_EMBED_MIN_BUDGET_MS,
} from '@/lib/kg/embedding-model';
import { RERANK_RENDER_MARGIN_MS } from '@/lib/kg/rerank';
import { prisma } from '@/lib/utils/db';
import { queryEmbedCache } from '@/services/knowledge-graph/config';

import {
  addRule,
  addRun,
  makeKgHarness,
  spaceAtom,
  wsAtom,
  type KgHarness,
} from './kg-test-harness';

const embedOne = embedText as jest.Mock;
const embedMany = embedTexts as jest.Mock;
const cosine = cosineSimilarity as jest.Mock;

let h: KgHarness;

beforeEach(async () => {
  embedOne.mockReset().mockResolvedValue([]);
  embedMany.mockReset().mockResolvedValue([]);
  cosine.mockReset().mockReturnValue(0);
  queryEmbedCache.clear();
  h = await makeKgHarness('embed');
});

afterEach(async () => {
  await h.cleanup();
});

describe('write embeds', () => {
  it('stores the vector and its model when the embed answers', async () => {
    embedOne.mockResolvedValue([0.1, 0.2, 0.3]);
    const id = await addRule(
      h,
      'vec',
      'Pin every dependency to an exact version'
    );
    expect(await wsAtom(h, id)).toMatchObject({
      embedding: [0.1, 0.2, 0.3],
      embeddingModel: KG_EMBEDDING_MODEL,
    });
    const retries = await prisma.contextOutboxEvent.count({
      where: { workspaceId: h.workspaceId, kind: ContextOutboxKind.ATOM_EMBED },
    });
    expect(retries).toBe(0);
  });

  it('stores the atom without a vector on a failed embed and queues one retry', async () => {
    embedOne.mockRejectedValue(new Error('no key'));
    const id = await addRule(
      h,
      'novec',
      'Pin every dependency to an exact version'
    );
    expect((await wsAtom(h, id))?.embedding).toBeUndefined();
    const retries = await prisma.contextOutboxEvent.findMany({
      where: { workspaceId: h.workspaceId, kind: ContextOutboxKind.ATOM_EMBED },
    });
    expect(retries.map((row) => row.payload)).toEqual([
      { atomId: id, spaceId: null },
    ]);
  });

  it('answers a blank body with no vector and swallows a failed retry insert', async () => {
    expect(await h.kg.embedAtomBody('   ', h.workspaceId)).toEqual({});
    expect(embedOne).not.toHaveBeenCalled();
    await expect(
      h.kg.enqueueEmbedRetry({
        workspaceId: 'no-such-ws',
        atomId: 'a',
        spaceId: null,
      })
    ).resolves.toBeUndefined();
  });

  it('batch embeds bodies index by index and all-or-nothing on a bad answer', async () => {
    expect(await h.kg.embedAtomBodies([], h.workspaceId)).toEqual([]);
    embedMany.mockResolvedValue([[1, 2], []]);
    expect(await h.kg.embedAtomBodies(['a', 'b'], h.workspaceId)).toEqual([
      { embedding: [1, 2], embeddingModel: KG_EMBEDDING_MODEL },
      {},
    ]);
    embedMany.mockResolvedValue([[1, 2]]);
    expect(await h.kg.embedAtomBodies(['a', 'b'], h.workspaceId)).toEqual([
      {},
      {},
    ]);
    embedMany.mockRejectedValue(new Error('outage'));
    expect(await h.kg.embedAtomBodies(['a'], h.workspaceId)).toEqual([{}]);
  });

  it('meters the asker when given, else the workspace owner', async () => {
    expect(
      await h.kg.embedMeter(h.workspaceId, 'kg_embed_query', 'asker')
    ).toEqual({
      workspaceId: h.workspaceId,
      userId: 'asker',
      feature: 'kg_embed_query',
    });
    expect(
      await h.kg.embedMeter(h.workspaceId, 'kg_embed_write')
    ).toMatchObject({
      userId: h.userId,
    });
    expect(await h.kg.rerankMeter(h.workspaceId)).toEqual({
      workspaceId: h.workspaceId,
      userId: h.userId,
      feature: 'kg_rerank',
    });
    expect(await h.kg.rerankMeter('no-such-ws')).toBeUndefined();
  });
});

describe('embedQuery', () => {
  it('embeds once and serves repeats from the cache', async () => {
    embedOne.mockResolvedValue([0.5, 0.5]);
    expect(
      await h.kg.embedQuery('  how do we deploy  ', h.workspaceId)
    ).toEqual([0.5, 0.5]);
    expect(await h.kg.embedQuery('how do we deploy', h.workspaceId)).toEqual([
      0.5, 0.5,
    ]);
    expect(embedOne).toHaveBeenCalledTimes(1);
  });

  it('returns null for a blank query, a failed embed or an empty vector', async () => {
    expect(await h.kg.embedQuery('  ', h.workspaceId)).toBeNull();
    embedOne.mockRejectedValueOnce(new Error('down'));
    expect(await h.kg.embedQuery('q one', h.workspaceId)).toBeNull();
    embedOne.mockResolvedValueOnce([]);
    expect(await h.kg.embedQuery('q two', h.workspaceId)).toBeNull();
  });

  it('skips the call when the deadline leaves no budget', async () => {
    expect(
      await h.kg.embedQuery('late query', h.workspaceId, {
        deadlineAt: Date.now(),
      })
    ).toBeNull();
    expect(embedOne).not.toHaveBeenCalled();
  });

  it('gives up at the deadline when the embed is slow', async () => {
    embedOne.mockImplementation(
      (_text: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
        })
    );
    const deadlineAt =
      Date.now() + RERANK_RENDER_MARGIN_MS + KG_QUERY_EMBED_MIN_BUDGET_MS + 50;
    expect(
      await h.kg.embedQuery('slow query', h.workspaceId, { deadlineAt })
    ).toBeNull();
  });
});

describe('computeSemanticCosines', () => {
  it('scores only atoms with a current vector of the right size', async () => {
    embedOne.mockResolvedValue([1, 0]);
    cosine.mockImplementation((_q: number[], v: number[]) => v[0]);
    const result = await h.kg.computeSemanticCosines(
      'cosine query',
      [
        {
          id: 'near',
          embedding: [0.9, 0.1],
          embeddingModel: KG_EMBEDDING_MODEL,
        },
        {
          id: 'far',
          embedding: [0.1, 0.9],
          embeddingModel: KG_EMBEDDING_MODEL,
        },
        { id: 'old-model', embedding: [0.9, 0.1], embeddingModel: 'other' },
        {
          id: 'wrong-dim',
          embedding: [0.9],
          embeddingModel: KG_EMBEDDING_MODEL,
        },
        { id: 'none' },
      ],
      0.5,
      h.workspaceId
    );
    expect([...result.cosines]).toEqual([['near', 0.9]]);
    expect(result.maxCosine).toBe(0.9);
    expect(result.scored).toBe(true);
  });

  it('is empty and unscored with no atoms or no query vector', async () => {
    const none = await h.kg.computeSemanticCosines('q', [], 0.1, h.workspaceId);
    expect(none.scored).toBe(false);
    const outage = await h.kg.computeSemanticCosines(
      'outage query',
      [{ id: 'a', embedding: [1], embeddingModel: KG_EMBEDDING_MODEL }],
      0.1,
      h.workspaceId
    );
    expect(outage.cosines.size).toBe(0);
    expect(outage.scored).toBe(false);
  });
});

describe('atomNeedsEmbedding', () => {
  it('wants a vector only for a live prose atom with a body and no current vector', () => {
    const base = { type: 'convention', body: 'text', reverted: false };
    expect(h.kg.atomNeedsEmbedding(base)).toBe(true);
    expect(h.kg.atomNeedsEmbedding({ ...base, reverted: true })).toBe(false);
    expect(h.kg.atomNeedsEmbedding({ ...base, type: 'task' })).toBe(false);
    expect(h.kg.atomNeedsEmbedding({ ...base, body: '  ' })).toBe(false);
    expect(
      h.kg.atomNeedsEmbedding({
        ...base,
        embedding: [1],
        embeddingModel: KG_EMBEDDING_MODEL,
      })
    ).toBe(false);
    expect(
      h.kg.atomNeedsEmbedding({
        ...base,
        embedding: [1],
        embeddingModel: 'old',
      })
    ).toBe(true);
  });
});

describe('backfills', () => {
  it('fills missing vectors in the workspace and every space, then finds none missing', async () => {
    const rule = await addRule(h, 'bf1', 'Rotate access keys every quarter');
    const run = await addRun(h, 'bfr', 'Rotated the deploy keys for staging', [
      'keys.tf',
    ]);
    embedMany.mockImplementation(async (bodies: string[]) =>
      bodies.map(() => [0.3, 0.4])
    );

    const result = await h.kg.backfillWorkspaceEmbeddings(h.workspaceId);
    expect(result).toEqual({
      workspaceExamined: 1,
      workspaceEmbedded: 1,
      spacesProcessed: 1,
      spaceExamined: 1,
      spaceEmbedded: 1,
    });
    expect((await wsAtom(h, rule))?.embedding).toEqual([0.3, 0.4]);
    expect((await spaceAtom(h, run))?.embedding).toEqual([0.3, 0.4]);

    const again = await h.kg.backfillWorkspaceProseEmbeddings(h.workspaceId);
    expect(again).toEqual({ examined: 1, missing: 0, embedded: 0 });
    expect(
      await h.kg.backfillSpaceProseEmbeddings(h.workspaceId, h.spaceId)
    ).toEqual({
      examined: 1,
      embedded: 0,
    });
  });

  it('limits a retry to the atoms named', async () => {
    const a = await addRule(h, 'only-a', 'Rotate access keys every quarter');
    const b = await addRule(h, 'only-b', 'Review IAM policies every month');
    embedMany.mockImplementation(async (bodies: string[]) =>
      bodies.map(() => [1, 1])
    );
    const result = await h.kg.backfillWorkspaceProseEmbeddings(
      h.workspaceId,
      new Set([a])
    );
    expect(result).toEqual({ examined: 2, missing: 1, embedded: 1 });
    expect((await wsAtom(h, b))?.embedding).toBeUndefined();
  });

  it('reports zero for a graph with no manifests', async () => {
    expect(await h.kg.backfillWorkspaceProseEmbeddings(h.workspaceId)).toEqual({
      examined: 0,
      missing: 0,
      embedded: 0,
    });
    expect(
      await h.kg.backfillSpaceProseEmbeddings(h.workspaceId, h.spaceId)
    ).toEqual({
      examined: 0,
      embedded: 0,
    });
  });
});
