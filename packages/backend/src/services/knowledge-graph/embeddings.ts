// Embeddings: metering, atom and query vectors, cosine scores and the backfills.

import type { MeterContext } from '@harbor/ai';
import { ContextOutboxKind } from '@prisma/client';

import {
  KG_EMBEDDING_MODEL,
  KG_QUERY_EMBED_HEDGE_MS,
  KG_QUERY_EMBED_MIN_BUDGET_MS,
} from '@/lib/kg/embedding-model';
import { hedgedCall } from '@/lib/kg/hedged-call';
import { RERANK_RENDER_MARGIN_MS } from '@/lib/kg/rerank';
import {
  KG_SCHEMA_VERSION,
  PROSE_ATOM_TYPES,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';
import { resolveWorkspaceUsageActor } from '@/lib/utils/usage-actor';

import { queryEmbedCacheGet, queryEmbedCacheSet } from './config';
import type { SemanticArmResult } from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * The local edition's model runs on this machine: no provider, no spend and
 * no usage row (`@harbor/ai` `local-embeddings.ts`). The hosted model is a
 * paid call with a metered row.
 */
const QUERY_EMBED_IS_FREE = KG_EMBEDDING_MODEL.startsWith('local/');

/** How a recall's query embed may run. */
export interface QueryEmbedOptions {
  deadlineAt?: number;
  billedTo?: string;
  /**
   * `never`: a paid embed is not made; the cache answers or the semantic arm
   * stays empty. Set by the app's recall preview. Absent means embed as usual.
   */
  paidEmbed?: 'never';
}

/**
 * Best-effort semantic embedding for a prose atom body. Called at capture, before
 * the synchronous manifest mutator, so the vector can be woven into the new entry.
 * It never blocks or fails capture:
 *   • embed throws (outage, no OpenAI key, timeout) → returns {} (no vector)
 *   • embed returns an empty or degenerate array → returns {}
 * In both cases the atom is stored without a fresh vector; the mutator preserves
 * any prior vector (never strips on a transient failure), and the backfill or
 * reconcile job fills a missing one later. The model id rides with the vector so a
 * later model swap is detectable. Shared by all five prose upserts (convention,
 * `Fact`, memory-chunk, doc, run-outcome).
 */
/**
 * Build the meter context for an embedding call.
 *
 * `feature` splits write from read, and that split is load-bearing: the write-cost
 * metric divides KG write spend by cited atoms, and a recall query folded into the
 * numerator would inflate the cost of building the corpus. Nothing on a stored
 * row says which side a call came from, so it cannot be fixed later.
 *
 * Returns `undefined` when no actor resolves, which skips metering rather than
 * throwing. `workspaceId` is required so the compiler catches a caller that forgets
 * it: an unmetered call only makes the cost ceiling read lower.
 */
export async function embedMeter(
  this: KnowledgeGraphService,
  workspaceId: string,
  feature: 'kg_embed_write' | 'kg_embed_query',
  billedTo?: string
): Promise<MeterContext | undefined> {
  const userId = billedTo ?? (await resolveWorkspaceUsageActor(workspaceId));
  return userId ? { workspaceId, userId, feature } : undefined;
}

/**
 * Meter context for the per-turn rerank call. Same shape as `embedMeter`:
 * the person who asked when there is one (`billedPersonOf`), else the owner.
 */
export async function rerankMeter(
  this: KnowledgeGraphService,
  workspaceId: string,
  billedTo?: string
): Promise<MeterContext | undefined> {
  const userId = billedTo ?? (await resolveWorkspaceUsageActor(workspaceId));
  return userId ? { workspaceId, userId, feature: 'kg_rerank' } : undefined;
}

export async function embedAtomBody(
  this: KnowledgeGraphService,
  body: string,
  workspaceId: string
): Promise<{ embedding?: number[]; embeddingModel?: string }> {
  const trimmed = body.trim();
  if (trimmed.length === 0) return {};
  try {
    const { embedText, maskIdentifiers } = await import('@harbor/ai');
    const vector = await embedText(trimmed, {
      model: KG_EMBEDDING_MODEL,
      meter: await this.embedMeter(workspaceId, 'kg_embed_write'),
      // The write half of a pair. It must mask identically to the query
      // half below or the two stop sharing a vector space: an atom stored
      // under `<email>` and a query embedded with the address intact land in
      // different places, and the only symptom is slightly worse recall that
      // nobody can attribute to anything. Deterministic type tokens
      // are what make the two halves agree without sharing state.
      pii: maskIdentifiers(),
    });
    if (Array.isArray(vector) && vector.length > 0) {
      return { embedding: vector, embeddingModel: KG_EMBEDDING_MODEL };
    }
  } catch (err) {
    logger.warn(
      '[kg] prose atom embed failed: stored without vector; the ATOM_EMBED outbox row will retry it',
      { error: err instanceof Error ? err.message : String(err) }
    );
  }
  return {};
}

/**
 * Queue a retry for a prose atom that committed without a vector.
 *
 * Call this when `embedAtomBody` came back empty on a non-empty body. An empty
 * return is ambiguous: "nothing to embed" for a blank body, "the embed failed" for
 * every other cause. Only the second deserves a retry, so the guard lives at the
 * call site where the body is in hand.
 *
 * Best-effort on the enqueue only: the atom write already committed. Reaches
 * `contextOutboxEvent` directly rather than through `ContextOutboxService.enqueue`
 * to avoid a service cycle. `spaceId: null` means workspace scope.
 */
export async function enqueueEmbedRetry(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    atomId: string;
    spaceId: string | null;
  }
): Promise<void> {
  try {
    await this.prisma.contextOutboxEvent.create({
      data: {
        workspaceId: args.workspaceId,
        kind: ContextOutboxKind.ATOM_EMBED,
        payload: { atomId: args.atomId, spaceId: args.spaceId },
      },
    });
    counter('kg.embed.retry_enqueued', { workspaceId: args.workspaceId });
  } catch (err) {
    logger.warn('[kg] embed-retry outbox enqueue failed (non-blocking)', {
      atomId: args.atomId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Batch variant of `embedAtomBody` for the chunk-plural
 * prose upserts (doc, memory-chunk). Returns a result per input body,
 * index-aligned with `bodies`. Best-effort and all-or-nothing per call: any
 * failure/degenerate response → every slot is `{}` (no vector) and the backfill
 * job fills them later. Never blocks or fails capture.
 */
export async function embedAtomBodies(
  this: KnowledgeGraphService,
  bodies: string[],
  workspaceId: string
): Promise<Array<{ embedding?: number[]; embeddingModel?: string }>> {
  const empty = bodies.map(() => ({}));
  if (bodies.length === 0) return empty;
  try {
    const { embedTexts, maskIdentifiers } = await import('@harbor/ai');
    const vectors = await embedTexts(
      bodies.map((b) => b.trim()),
      {
        model: KG_EMBEDDING_MODEL,
        meter: await this.embedMeter(workspaceId, 'kg_embed_write'),
        pii: maskIdentifiers(),
      }
    );
    if (!Array.isArray(vectors) || vectors.length !== bodies.length) {
      return empty;
    }
    return vectors.map((vec) =>
      Array.isArray(vec) && vec.length > 0
        ? { embedding: vec, embeddingModel: KG_EMBEDDING_MODEL }
        : {}
    );
  } catch (err) {
    logger.warn(
      '[kg] prose chunk embed failed: stored without vectors; backfill will fill them later',
      { error: err instanceof Error ? err.message : String(err) }
    );
    return empty;
  }
}

/**
 * Embed the intent query for the semantic retrieval arm. Best-effort and cached
 * (see `queryEmbedCache`): steady-state a recall makes one embed call, repeat turns
 * none. On any failure (outage, no OpenAI key, timeout, degenerate response) it
 * returns `null` so the semantic arm contributes nothing, and the caller degrades
 * to the exact-distinctive lexical arm or the nudge, never to full-corpus BM25.
 *
 * This is the opposite of the contradiction detector's policy (`scoreSemanticPool`
 * and `gateNarrow` fall back to lexical, which is safe there). Recall must degrade
 * to silence, or an outage floods the turn with lexical noise. Do not unify the two
 * into one shared embed helper.
 */
export async function embedQuery(
  this: KnowledgeGraphService,
  query: string,
  workspaceId: string,
  opts: QueryEmbedOptions = {}
): Promise<number[] | null> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return null;
  // Cache hit = no provider call = no spend, so deliberately no usage row.
  // A metered row here would report cost for a call that never happened.
  const cached = queryEmbedCacheGet(trimmed);
  if (cached) return cached;
  // A caller that may not spend gets the cache or nothing, unless the model
  // runs on this machine and costs nothing.
  if (opts.paidEmbed === 'never' && !QUERY_EMBED_IS_FREE) return null;
  // Spend what the caller has left,
  // or nothing. This is the one vendor call BEFORE the reader, and it took
  // the package's own 15 s cap with two retries while the reader after it
  // already stepped aside under the same deadline. The render margin is the
  // reader's, on purpose: the two stages count from the same clock, so the
  // one headroom figure has to mean the same thing in both.
  let signal: AbortSignal | undefined;
  if (opts.deadlineAt !== undefined) {
    const budgetMs = opts.deadlineAt - Date.now() - RERANK_RENDER_MARGIN_MS;
    if (budgetMs < KG_QUERY_EMBED_MIN_BUDGET_MS) {
      counter('kg.embed.deadline_skipped', {
        workspaceId,
        reason: 'no_budget',
      });
      logger.info('[kg] query embed skipped, deadline too close', {
        budgetMs,
        minBudgetMs: KG_QUERY_EMBED_MIN_BUDGET_MS,
      });
      return null;
    }
    signal = AbortSignal.timeout(budgetMs);
  }
  try {
    const { embedText, maskIdentifiers } = await import('@harbor/ai');
    const meter = await this.embedMeter(
      workspaceId,
      'kg_embed_query',
      opts.billedTo
    );
    // A second copy after KG_QUERY_EMBED_HEDGE_MS of silence, so one slow embed does
    // not cost a whole recall. Each copy bills its own row, because each is a real
    // call.
    const {
      value: vec,
      hedged,
      winner,
    } = await hedgedCall(
      () =>
        embedText(trimmed, {
          model: KG_EMBEDDING_MODEL,
          meter: meter,
          // The READ half. the note on the write half in `embedAtomBody`.
          pii: maskIdentifiers(),
          // Raced against the package's 15 s cap, never replacing it.
          ...(signal ? { signal } : {}),
        }),
      KG_QUERY_EMBED_HEDGE_MS
    );
    if (hedged) counter('kg.embed.hedged', { winner });
    if (Array.isArray(vec) && vec.length > 0) {
      queryEmbedCacheSet(trimmed, vec);
      return vec;
    }
  } catch (err) {
    if (signal?.aborted) {
      // Not an outage: the deadline arrived first. Counted apart from a
      // failed call so a rising number here reads as "the client budget is
      // too tight for the embed", not "the provider is down".
      counter('kg.embed.deadline_skipped', {
        workspaceId,
        reason: 'aborted',
      });
      logger.info('[kg] query embed aborted at the deadline', {
        deadlineAt: opts.deadlineAt,
      });
      return null;
    }
    logger.warn(
      '[kg] query embed failed: semantic arm empty (degrade to silence, not lexical)',
      { error: err instanceof Error ? err.message : String(err) }
    );
  }
  return null;
}

/**
 * The semantic retrieval arm. Embeds the query once
 * (via `embedQuery`) and returns `atomId → cosine` for every atom carrying a
 * current-model vector whose cosine ≥ `floor`. Shared by both engines
 * (`buildContextForRun` and `searchWorkspace`/`searchSpace`).
 *
 * Degrades to silence, never lexical: a query-embed outage → the query vector
 * is `null` → an empty map (no semantic candidates); an atom with a missing /
 * stale-model / wrong-dim vector is skipped (it can still qualify via the exact
 * lexical arm). Cosine over a few-thousand resident vectors is a plain in-memory
 * O(n) dot product, no pgvector.
 */
export async function computeSemanticCosines(
  this: KnowledgeGraphService,
  query: string,
  atoms: ReadonlyArray<{
    id: string;
    embedding?: number[];
    embeddingModel?: string;
  }>,
  floor: number,
  // Metering: attributes the query-embed call to a workspace. It is required, since
  // an unattributed embed bills nobody. See `embedMeter`. Every caller has a
  // `workspaceId: string` in scope; there is no legitimate "no workspace" recall.
  workspaceId: string,
  // The hook path's deadline, forwarded to the query embed. Absent on the
  // MCP search paths, which keep the package cap. `billedTo` is the person
  // whose prompt this is (`billedPersonOf`), forwarded to the embed's row.
  opts: QueryEmbedOptions = {}
): Promise<SemanticArmResult> {
  const out = new Map<string, number>();
  // `scored` is the half that makes an outage distinguishable from a
  // topic miss. Both produce an empty map, they mean opposite things, and the
  // turn gate below acts on one of them: "nothing in the corpus is close to
  // this" is a reason to stay quiet, "we could not embed the query" is a
  // reason to fall through to the lexical arm.
  const empty: SemanticArmResult = {
    cosines: out,
    maxCosine: 0,
    scored: false,
    embedMs: 0,
    cosineMs: 0,
  };
  if (atoms.length === 0) return empty;
  const embedStartedAt = Date.now();
  const queryVec = await this.embedQuery(query, workspaceId, opts);
  const embedMs = Date.now() - embedStartedAt;
  // An outage still costs its timeout, so the failed path reports what it spent.
  if (!queryVec) return { ...empty, embedMs }; // outage / degenerate / deadline
  let cosine: (a: number[], b: number[]) => number;
  try {
    ({ cosineSimilarity: cosine } = await import('@harbor/ai'));
  } catch {
    return { ...empty, embedMs };
  }
  let maxCosine = 0;
  let scored = false;
  const cosineStartedAt = Date.now();
  for (const atom of atoms) {
    const vec = atom.embedding;
    if (
      !Array.isArray(vec) ||
      vec.length === 0 ||
      atom.embeddingModel !== KG_EMBEDDING_MODEL ||
      vec.length !== queryVec.length
    ) {
      continue;
    }
    const cos = cosine(queryVec, vec);
    scored = true;
    if (cos > maxCosine) maxCosine = cos;
    if (cos >= floor) out.set(atom.id, cos);
  }
  return {
    cosines: out,
    maxCosine,
    scored,
    embedMs,
    cosineMs: Date.now() - cosineStartedAt,
  };
}

/** True iff `atom` is a live prose atom missing a vector for the current
 * embedding model. Structural param so it serves both workspace + space
 * atom unions (both carry `embedding`/`embeddingModel` on their base). */
export function atomNeedsEmbedding(
  this: KnowledgeGraphService,
  atom: {
    type: string;
    body: string;
    reverted: boolean;
    embedding?: number[];
    embeddingModel?: string;
  }
): boolean {
  if (atom.reverted) return false;
  if (!(PROSE_ATOM_TYPES as readonly string[]).includes(atom.type)) {
    return false;
  }
  if (!atom.body || atom.body.trim().length === 0) return false;
  const hasCurrentVector =
    Array.isArray(atom.embedding) &&
    atom.embedding.length > 0 &&
    atom.embeddingModel === KG_EMBEDDING_MODEL;
  return !hasCurrentVector;
}

/** Embed the prose atoms that still lack a current vector, in chunks so a
 * transient failure loses only one chunk (not the whole workspace). Returns
 * id → vector for the atoms successfully embedded. */
export async function computeMissingProseEmbeddings(
  this: KnowledgeGraphService,
  atoms: Array<{
    id: string;
    type: string;
    body: string;
    reverted: boolean;
    embedding?: number[];
    embeddingModel?: string;
  }>,
  // Metering: this is the backfill path, the largest embedding spender in the system
  // (it re-embeds in chunks of 128 across a whole corpus), so it must be attributed.
  // Every caller takes `workspaceId: string` as its first required argument and passes
  // it here.
  workspaceId: string,
  // Restrict the sweep to specific atoms. Undefined means the whole scope, the person
  // backfill's behaviour. This lets the `ATOM_EMBED` outbox retry cost one atom:
  // otherwise a single failed write right after a `KG_EMBEDDING_MODEL` bump, when
  // every atom needs a vector, would re-embed the entire corpus from a queue row and
  // again on each retry.
  onlyAtomIds?: ReadonlySet<string>
): Promise<Map<string, { embedding: number[]; embeddingModel: string }>> {
  const out = new Map<
    string,
    { embedding: number[]; embeddingModel: string }
  >();
  const targets = atoms.filter(
    (a) => (!onlyAtomIds || onlyAtomIds.has(a.id)) && this.atomNeedsEmbedding(a)
  );
  const CHUNK = 128;
  for (let i = 0; i < targets.length; i += CHUNK) {
    const slice = targets.slice(i, i + CHUNK);
    const vectors = await this.embedAtomBodies(
      slice.map((a) => a.body),
      workspaceId
    );
    slice.forEach((atom, j) => {
      const v = vectors[j];
      if (v?.embedding && v.embeddingModel) {
        out.set(atom.id, {
          embedding: v.embedding,
          embeddingModel: v.embeddingModel,
        });
      }
    });
  }
  return out;
}

/** Backfill embeddings on the workspace-scoped prose atoms (convention /
 * `Fact` / memory-chunk). */
export async function backfillWorkspaceProseEmbeddings(
  this: KnowledgeGraphService,
  workspaceId: string,
  // Scope the repair to specific atoms - the `ATOM_EMBED` outbox retry passes
  // the one atom whose write-path embed failed. Omitted, so the full sweep.
  onlyAtomIds?: ReadonlySet<string>
): Promise<{ examined: number; missing: number; embedded: number }> {
  const loaded = await this.loadWorkspaceManifest(workspaceId);
  if (!loaded) return { examined: 0, missing: 0, embedded: 0 };
  // What the sweep found, before it tried. `missing - embedded`
  // after the call is the count nothing else in the system reports: atoms
  // recall can only reach by their words.
  const missing = loaded.manifest.atoms.filter(
    (a) => (!onlyAtomIds || onlyAtomIds.has(a.id)) && this.atomNeedsEmbedding(a)
  ).length;

  const vectorsById = await this.computeMissingProseEmbeddings(
    loaded.manifest.atoms,
    workspaceId,
    onlyAtomIds
  );
  if (vectorsById.size === 0) {
    return { examined: loaded.manifest.atoms.length, missing, embedded: 0 };
  }

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'embedding-backfill',
    mutator: (prev) => {
      if (!prev) {
        return {
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            workspaceId,
            updatedAt: new Date().toISOString(),
            atoms: [],
          },
          atomWrites: [],
          noChange: true,
        };
      }
      // Immutable update (mirrors the reinforcement mutator): build new atom objects for
      // the changed atoms so the PG-truth delta detects the change. Mutating
      // `atom.embedding` in place would leave `prevAtomsSnapshot[i] === next.atoms[i]`, so
      // the `JSON.stringify(prev) === JSON.stringify(atom)` skip in `persistAtomsToDb`
      // would fire and the embedding would never be written to `kg_atoms`.
      let changed = 0;
      const atoms = prev.atoms.map((atom) => {
        const v = vectorsById.get(atom.id);
        // Re-check under the CAS load: skip if a concurrent write already
        // gave this atom a current vector.
        if (v && this.atomNeedsEmbedding(atom)) {
          changed++;
          return {
            ...atom,
            embedding: v.embedding,
            embeddingModel: v.embeddingModel,
          };
        }
        return atom;
      });
      if (changed === 0) return { next: prev, atomWrites: [], noChange: true };
      return {
        next: { ...prev, atoms, updatedAt: new Date().toISOString() },
        atomWrites: [],
      };
    },
  });

  logger.info('[kg] workspace prose embedding backfill', {
    workspaceId,
    examined: loaded.manifest.atoms.length,
    missing,
    embedded: vectorsById.size,
  });
  return {
    examined: loaded.manifest.atoms.length,
    missing,
    embedded: vectorsById.size,
  };
}

/** Backfill embeddings on one space manifest's prose atoms (doc /
 * run-outcome). */
export async function backfillSpaceProseEmbeddings(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string,
  // See the workspace-scope twin - the `ATOM_EMBED` retry for a run-outcome
  // atom lands here with a single id.
  onlyAtomIds?: ReadonlySet<string>
): Promise<{ examined: number; embedded: number }> {
  const loaded = await this.loadManifest(workspaceId, spaceId);
  if (!loaded) return { examined: 0, embedded: 0 };

  const vectorsById = await this.computeMissingProseEmbeddings(
    loaded.manifest.atoms,
    workspaceId,
    onlyAtomIds
  );
  if (vectorsById.size === 0) {
    return { examined: loaded.manifest.atoms.length, embedded: 0 };
  }

  await this.mutateManifest({
    workspaceId,
    spaceId,
    writerType: 'embedding-backfill',
    mutator: (prev) => {
      if (!prev) {
        return {
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            spaceId,
            updatedAt: new Date().toISOString(),
            atoms: [],
          },
          atomWrites: [],
          noChange: true,
        };
      }
      // IMMUTABLE update - see `backfillWorkspaceProseEmbeddings` for why an
      // in-place field edit is silently dropped by the PG-truth delta.
      let changed = 0;
      const atoms = prev.atoms.map((atom) => {
        const v = vectorsById.get(atom.id);
        if (v && this.atomNeedsEmbedding(atom)) {
          changed++;
          return {
            ...atom,
            embedding: v.embedding,
            embeddingModel: v.embeddingModel,
          };
        }
        return atom;
      });
      if (changed === 0) return { next: prev, atomWrites: [], noChange: true };
      return {
        next: { ...prev, atoms, updatedAt: new Date().toISOString() },
        atomWrites: [],
      };
    },
  });

  counter('kg.backfill.embeddings', { workspaceId, spaceId });
  return {
    examined: loaded.manifest.atoms.length,
    embedded: vectorsById.size,
  };
}

/**
 * Workspace-wide embedding backfill: the workspace manifest + every space
 * manifest. Per-space failures are logged and skipped so one bad manifest
 * never aborts the run. One-shot operator job, dev job `kg-backfill-embeddings`.
 */
export async function backfillWorkspaceEmbeddings(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<{
  workspaceExamined: number;
  workspaceEmbedded: number;
  spacesProcessed: number;
  spaceExamined: number;
  spaceEmbedded: number;
}> {
  const ws = await this.backfillWorkspaceProseEmbeddings(workspaceId);
  const spaceIds = await this.listSpaceIdsWithManifest(workspaceId);
  let spaceExamined = 0;
  let spaceEmbedded = 0;
  for (const spaceId of spaceIds) {
    try {
      const r = await this.backfillSpaceProseEmbeddings(workspaceId, spaceId);
      spaceExamined += r.examined;
      spaceEmbedded += r.embedded;
    } catch (err) {
      logger.warn('[kg] embedding backfill: space failed', {
        workspaceId,
        spaceId,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }
  logger.info('[kg] workspace embedding backfill complete', {
    workspaceId,
    spacesProcessed: spaceIds.length,
    workspaceEmbedded: ws.embedded,
    spaceEmbedded,
  });
  return {
    workspaceExamined: ws.examined,
    workspaceEmbedded: ws.embedded,
    spacesProcessed: spaceIds.length,
    spaceExamined,
    spaceEmbedded,
  };
}
