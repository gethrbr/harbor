// Confidence over time: what use, completions, reviews and dedupes do to an atom.

import { Prisma, KGEventType, ContextOutboxKind } from '@prisma/client';

import { withSpaceNames } from '@/lib/kg/legacy-space-names';
import { reinforcesOnUse } from '@/lib/kg/reinforce-on-use';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';
import {
  KG_LIMITS,
  KG_SCHEMA_VERSION,
  KG_TYPE_BUDGETS,
  type AtomType,
  type KnowledgeManifest,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
  isSeedAtom,
  applyLedgerOutcome,
  type OutcomePolarity,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';

import { getLatestInjectionByAtom } from '../spawn-injection-log.service';
import { RETRIEVAL_TOUCH, RETRIEVAL_TOUCH_WINDOW_MS } from './config';
import { buildInjectedAtomMeta } from './results';
import { isPgSourceOfTruthEnabled } from './storage';
import type { PrismaLike } from './storage';
import { jaccard, round2 } from './text';
import type { KnowledgeContextResult, RecallAfterApproveStats } from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * Returns true when an atom was already retrieval-touched within the dedupe
 * window, so a second/third near-simultaneous retrieval in the same session
 * is a no-op. Stateless (reads the atom's own `lastAccessedAt`) → safe across
 * horizontally-scaled backend instances. See RETRIEVAL_TOUCH_WINDOW_MS.
 */
export function retrievalTouchIsFresh(
  this: KnowledgeGraphService,
  lastAccessedAt: string,
  nowMs: number
): boolean {
  const lastMs = Date.parse(lastAccessedAt);
  return Number.isFinite(lastMs) && nowMs - lastMs < RETRIEVAL_TOUCH_WINDOW_MS;
}

/**
 * One served atom's retrieval touch, or `null` when both of its clocks were
 * stamped inside the dedupe window and there is nothing to write.
 *
 * Two clocks, deduped separately. `lastAccessedAt`
 * and the confidence nudge are the ranking touch. `lastServedAt` is the serve
 * clock the provisional-decay pass reads, and it gets its own freshness check
 * because a re-upsert resets `lastAccessedAt` to now: keyed on that alone, a
 * serve inside five minutes of a reconcile heal would never be recorded.
 */
export function retrievalTouch<
  T extends {
    lastAccessedAt: string;
    lastServedAt?: string;
    confidence: number;
  },
>(
  this: KnowledgeGraphService,
  atom: T,
  nowMs: number,
  now: string,
  onUse = false
): T | null {
  const touchIsFresh = this.retrievalTouchIsFresh(atom.lastAccessedAt, nowMs);
  const serveIsFresh =
    atom.lastServedAt !== undefined &&
    this.retrievalTouchIsFresh(atom.lastServedAt, nowMs);
  // Under `reinforcesOnUse` a serve is only a serve.
  // The serve clock still moves, because the provisional-decay pass reads
  // it; the ranking touch waits for a citation.
  if (onUse) return serveIsFresh ? null : { ...atom, lastServedAt: now };
  if (touchIsFresh && serveIsFresh) return null;
  if (touchIsFresh) return { ...atom, lastServedAt: now };
  return {
    ...atom,
    lastAccessedAt: now,
    lastServedAt: now,
    confidence: Math.min(0.95, atom.confidence + RETRIEVAL_TOUCH),
  };
}

/**
 * Hybrid retrieval touch: refresh
 * `lastAccessedAt` + a tiny `RETRIEVAL_TOUCH` confidence nudge for surfaced
 * atoms, deduped to at most once per window, so a session's several retrieval
 * paths cannot inflate an atom from pure retrieval noise. Real confidence is earned at
 * outcome time (`reinforceFromCompletion`), not here.
 */
export async function recordSuccessfulInjection(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId?: string;
    atomIds: string[];
  }
): Promise<void> {
  const { workspaceId, spaceId, atomIds } = args;
  if (atomIds.length === 0) return;
  const onUse = reinforcesOnUse(workspaceId);

  const { wsAtomIds, projAtomIds } = await this.splitServedAtomsByScope({
    workspaceId,
    spaceId,
    atomIds,
  });

  if (wsAtomIds.size > 0) {
    try {
      await this.mutateWorkspaceManifest({
        workspaceId,
        writerType: 'reinforcement-workspace',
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
          const nowMs = Date.now();
          const now = new Date(nowMs).toISOString();
          let changed = false;
          const atoms = prev.atoms.map((a) => {
            if (!wsAtomIds.has(a.id)) return a;
            // Windowed dedupe - skip atoms touched within the window so the
            // session-start retrieval burst can't re-touch the same atom.
            const touched = this.retrievalTouch(a, nowMs, now, onUse);
            if (!touched) return a;
            changed = true;
            return touched;
          });
          if (!changed) return { next: prev, atomWrites: [], noChange: true };
          return { next: { ...prev, atoms, updatedAt: now }, atomWrites: [] };
        },
      });
    } catch (error) {
      logger.warn('[kg] recordSuccessfulInjection workspace failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  if (projAtomIds.size > 0 && spaceId) {
    try {
      await this.mutateManifest({
        workspaceId,
        spaceId,
        writerType: 'reinforcement',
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
          const nowMs = Date.now();
          const now = new Date(nowMs).toISOString();
          let changed = false;
          const atoms = prev.atoms.map((a) => {
            if (!projAtomIds.has(a.id)) return a;
            // Windowed dedupe - see workspace branch above.
            const touched = this.retrievalTouch(a, nowMs, now, onUse);
            if (!touched) return a;
            changed = true;
            return touched;
          });
          if (!changed) return { next: prev, atomWrites: [], noChange: true };
          return { next: { ...prev, atoms, updatedAt: now }, atomWrites: [] };
        },
      });
    } catch (error) {
      logger.warn('[kg] recordSuccessfulInjection space failed', {
        spaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}

/**
 * Which served atoms live in the workspace scope and which in this space's, so the
 * touch runs one mutation per scope that holds any of them. Read off `kg_atoms`, not
 * the object-store manifests: parsing the whole workspace manifest (mostly embeddings) on every
 * served bundle just to read ids is a large memory spike, and under PG-truth the object store is
 * the async DR copy and the wrong store to ask. Under the kill switch the object store is the
 * truth again and the manifests are read.
 */
export async function splitServedAtomsByScope(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId?: string;
    atomIds: string[];
  }
): Promise<{ wsAtomIds: Set<string>; projAtomIds: Set<string> }> {
  const { workspaceId, spaceId, atomIds } = args;
  const wsAtomIds = new Set<string>();
  const projAtomIds = new Set<string>();

  if (isPgSourceOfTruthEnabled()) {
    // Live rows only: the funnel builds `prev` from live rows, so a touch on a
    // reverted atom could only come back `noChange`.
    try {
      const rows = await this.prisma.kgAtom.findMany({
        where: { workspaceId, id: { in: atomIds }, reverted: false },
        select: { id: true, spaceId: true },
      });
      for (const row of rows) {
        if (row.spaceId === null) wsAtomIds.add(row.id);
        else if (row.spaceId === spaceId) projAtomIds.add(row.id);
      }
    } catch (error) {
      logger.warn('[kg] recordSuccessfulInjection scope read failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
    return { wsAtomIds, projAtomIds };
  }

  const [wsLoaded, projLoaded] = await Promise.all([
    this.loadWorkspaceManifest(workspaceId).catch(() => null),
    spaceId ? this.loadManifest(workspaceId, spaceId).catch(() => null) : null,
  ]);
  for (const id of atomIds) {
    if (wsLoaded?.manifest.atoms.some((a) => a.id === id)) {
      wsAtomIds.add(id);
    } else if (projLoaded?.manifest.atoms.some((a) => a.id === id)) {
      projAtomIds.add(id);
    }
  }
  return { wsAtomIds, projAtomIds };
}

/**
 * Session-start retrieval - no query text available. Returns top atoms
 * ranked by confidence (most-used atoms surface first), with type-diversity
 * caps. Used by MCP `harbor_get_knowledge` when no taskContext is provided.
 */
export async function getTopAtomsByConfidence(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId?: string | null;
    charBudget: number;
    excludeTypes?: string[];
  }
): Promise<KnowledgeContextResult> {
  const { workspaceId, spaceId, charBudget, excludeTypes } = args;
  const startedAt = Date.now();

  logger.info('[kg] getTopAtomsByConfidence START', {
    workspaceId,
    spaceId,
    charBudget,
  });

  const loadPromises: [
    Promise<{ manifest: WorkspaceKnowledgeManifest; etag: string } | null>,
    Promise<{ manifest: KnowledgeManifest; etag: string } | null>,
  ] = [
    this.loadWorkspaceManifest(workspaceId).catch(() => null),
    spaceId
      ? this.loadManifest(workspaceId, spaceId).catch(() => null)
      : Promise.resolve(null),
  ];
  const [wsLoaded, projLoaded] = await Promise.all(loadPromises);

  // Corpus hygiene: same seed guard as buildContextForRun.
  const wsAtoms = (wsLoaded?.manifest.atoms ?? []).filter(
    (a) => !isSeedAtom(a)
  );
  const projAtoms = (projLoaded?.manifest.atoms ?? []).filter(
    (a) => !isSeedAtom(a)
  );

  logger.info('[kg] topK: manifests loaded', {
    wsAtomCount: wsAtoms.length,
    projAtomCount: projAtoms.length,
    wsTypes: this.countByType(wsAtoms),
    projTypes: this.countByType(projAtoms),
  });

  if (wsAtoms.length === 0 && projAtoms.length === 0) {
    logger.info('[kg] getTopAtomsByConfidence → EMPTY');
    return { block: '', chars: 0, atomIds: [] };
  }

  const scopedWsAtoms = this.filterWorkspaceAtomsByScope(wsAtoms, {
    workspaceId,
    spaceId: spaceId ?? undefined,
  });

  logger.info('[kg] topK: scope filter', {
    before: wsAtoms.length,
    after: scopedWsAtoms.length,
  });

  const allAtoms: ManifestEntry[] = [
    ...(scopedWsAtoms as ManifestEntry[]),
    ...projAtoms.filter((a) => !a.reverted),
  ];

  const excludeSet = excludeTypes ? new Set(excludeTypes) : null;
  const eligible = allAtoms.filter(
    (a) => a.confidence >= 0.3 && (!excludeSet || !excludeSet.has(a.type))
  );
  eligible.sort((a, b) => {
    const confDiff = b.confidence - a.confidence;
    if (confDiff !== 0) return confDiff;
    return (
      new Date(b.lastAccessedAt).getTime() -
      new Date(a.lastAccessedAt).getTime()
    );
  });

  logger.info('[kg] topK: eligible atoms', {
    total: allAtoms.length,
    eligible: eligible.length,
    top5: eligible.slice(0, 5).map((a) => ({
      id: a.id,
      type: a.type,
      confidence: a.confidence,
      body: a.body.slice(0, 60),
    })),
  });

  const selected: ManifestEntry[] = [];
  const typeCounts = new Map<string, number>();
  let used = 0;
  // See buildContextForRun; true when the budget stopped us.
  let budgetExhausted = false;

  for (const atom of eligible) {
    if (selected.length >= KG_LIMITS.INJECTION_TOTAL_CAP) break;
    const typeCap = KG_TYPE_BUDGETS[atom.type as AtomType] ?? 3;
    if ((typeCounts.get(atom.type) ?? 0) >= typeCap) continue;

    // This path renders grouped too, so it is priced by rendering. Unnumbered
    // (`renderGroupedOutput(selected)` below passes no ordinals), hence 0.
    const projected = this.groupedBundleCost([...selected, atom], undefined);
    if (projected > charBudget) {
      // Skip the oversized pick, do not abandon the bundle: a `break` here would return
      // whatever was selected so far and never look at candidate #2, so one long atom
      // would truncate (or on the first iteration zero) the session-start bundle. This is
      // the no-query path behind MCP `harbor_get_knowledge`. The char budget is the
      // binding constraint here because `KG_TYPE_BUDGETS` rarely stops selection first.
      budgetExhausted = true;
      continue;
    }

    used = projected;
    selected.push(atom);
    typeCounts.set(atom.type, (typeCounts.get(atom.type) ?? 0) + 1);
  }

  if (selected.length === 0) {
    logger.info('[kg] getTopAtomsByConfidence → no atoms selected');
    return {
      block: '',
      chars: 0,
      atomIds: [],
      candidateCount: eligible.length,
      budgetExhausted,
    };
  }

  const block = this.renderGroupedOutput(selected);

  logger.info('[kg] getTopAtomsByConfidence DONE', {
    selected: selected.length,
    charsUsed: used,
    typeCounts: Object.fromEntries(typeCounts),
    latencyMs: Date.now() - startedAt,
    selectedAtoms: selected.map((a) => ({
      id: a.id,
      type: a.type,
      confidence: a.confidence,
      body: a.body.slice(0, 60),
    })),
  });

  return {
    block,
    chars: block.length,
    atomIds: selected.map((a) => a.id),
    candidateCount: eligible.length,
    budgetExhausted,
    atoms: buildInjectedAtomMeta(selected),
  };
}

/**
 * Post-run reinforcement - adjusts atom confidence based on actual usage.
 * Boosts atoms whose tags overlap with what the agent actually changed;
 * decays atoms that were injected but ignored. Adds persistent cross-manifest
 * edges (`applied-to`, `applied-in`) so the graph self-densifies over time.
 */
export async function reinforceFromCompletion(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    injectedAtomIds: string[];
    completionTags: string[];
    taskAtomId?: string;
    prisma?: PrismaLike;
  }
): Promise<void> {
  const { workspaceId, spaceId, injectedAtomIds, completionTags, taskAtomId } =
    args;
  if (injectedAtomIds.length === 0) return;

  const completionTagSet = new Set(
    completionTags.map((t) => this.normalizeTag(t)).filter(Boolean)
  );
  if (completionTagSet.size === 0) return;

  const [wsLoaded, projLoaded] = await Promise.all([
    this.loadWorkspaceManifest(workspaceId).catch(() => null),
    this.loadManifest(workspaceId, spaceId).catch(() => null),
  ]);

  const wsAtomIds = new Set<string>();
  const projAtomIds = new Set<string>();
  for (const id of injectedAtomIds) {
    if (wsLoaded?.manifest.atoms.some((a) => a.id === id)) {
      wsAtomIds.add(id);
    } else if (projLoaded?.manifest.atoms.some((a) => a.id === id)) {
      projAtomIds.add(id);
    }
  }

  const injectedConventionIds: string[] = [];
  const appliedToEdges: { atomId: string; weight: number }[] = [];
  // The conventionIds of provisional atoms that GRADUATE this
  // completion (earn a genuine reinforcement). Collected in the workspace mutator
  // below and mirrored to `Convention.autoProvisional=false` in Postgres after.
  const graduatedProvisionalConvIds: string[] = [];
  // Only enqueue the durable graduation column-flip
  // once the manifest marker-clear has actually COMMITTED. A mutator throw leaves
  // the atom still provisional in the manifest, so flipping the column would be
  // the (safe but pointless) opposite drift.
  let wsManifestCommitted = false;

  if (wsAtomIds.size > 0) {
    try {
      await this.mutateWorkspaceManifest({
        workspaceId,
        writerType: 'reinforcement-workspace',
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
          const now = new Date().toISOString();
          let changed = false;
          const atoms = prev.atoms.map((atom) => {
            if (!wsAtomIds.has(atom.id)) return atom;

            const contentTags = new Set(
              atom.tags.filter((t) => !t.startsWith('scope:'))
            );
            const overlap = jaccard(contentTags, completionTagSet);

            if (atom.type === 'convention') {
              injectedConventionIds.push(atom.id);
            }

            if (overlap >= 0.2) {
              changed = true;
              const newEdges = [...atom.edges];
              if (
                taskAtomId &&
                atom.type === 'convention' &&
                !newEdges.some(
                  (e) => e.type === 'applied-to' && e.targetId === taskAtomId
                )
              ) {
                const edgeWeight = round2(overlap);
                newEdges.push({
                  targetId: taskAtomId,
                  type: 'applied-to' as const,
                  weight: edgeWeight,
                  createdAt: now,
                });
                appliedToEdges.push({ atomId: atom.id, weight: edgeWeight });
                if (newEdges.length > KG_LIMITS.MAX_EDGES_PER_ATOM) {
                  newEdges.sort((a, b) => b.weight - a.weight);
                  newEdges.length = KG_LIMITS.MAX_EDGES_PER_ATOM;
                }
              }
              // GRADUATION (N=1): a provisional auto-inserted
              // convention that earns a genuine reinforcement (overlap ≥ 0.2 - a
              // real outcome, not a bare injection touch) graduates to full weight.
              // Clear the manifest marker here; the Postgres mirror is flipped
              // best-effort after this mutation. No-op for the common non-provisional
              // atom.
              let graduated = false;
              if (atom.type === 'convention' && atom.autoProvisional === true) {
                graduated = true;
                graduatedProvisionalConvIds.push(atom.conventionId);
              }
              return {
                ...atom,
                confidence: Math.min(0.95, atom.confidence + 0.05),
                lastAccessedAt: now,
                // Genuine reinforcement: moves the decay/expiry clock.
                lastReinforcedAt: now,
                edges: newEdges,
                ...(graduated ? { autoProvisional: false } : {}),
              };
            } else if (overlap === 0) {
              changed = true;
              return {
                ...atom,
                confidence: Math.max(0.3, atom.confidence - 0.02),
              };
            }
            return atom;
          });

          if (!changed) {
            return { next: prev, atomWrites: [], noChange: true };
          }
          return {
            next: { ...prev, atoms, updatedAt: now },
            atomWrites: [],
          };
        },
      });
      wsManifestCommitted = true;
    } catch (error) {
      logger.warn('[kg] reinforceFromCompletion workspace failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  // Mirror graduation to Postgres (the `Convention.autoProvisional` column that decay's
  // drift guard and the /context badge key on). The flip is enqueued as a
  // `CONVENTION_GRADUATE` outbox row (drained by `graduateConventionAtom`) so a lost
  // flip is retried: a stale-true column would let provisional decay archive a
  // graduated atom. It writes `contextOutboxEvent` directly to avoid the KG-outbox
  // service cycle, and is not atomic with the manifest clear above.
  if (wsManifestCommitted && graduatedProvisionalConvIds.length > 0) {
    const client = args.prisma ?? this.prisma;
    const uniqueConvIds = Array.from(new Set(graduatedProvisionalConvIds));
    await Promise.all(
      uniqueConvIds.map((conventionId) =>
        client.contextOutboxEvent.create({
          data: {
            workspaceId,
            kind: ContextOutboxKind.CONVENTION_GRADUATE,
            payload: { conventionId, workspaceId },
          },
        })
      )
    ).catch((err: unknown) => {
      logger.warn(
        '[kg] provisional graduation outbox enqueue failed (non-blocking)',
        { error: err instanceof Error ? err.message : 'unknown' }
      );
    });
  }

  // Increment Postgres injection counts so /context/* UI stays accurate
  if (injectedConventionIds.length > 0 && args.prisma) {
    const convIds = injectedConventionIds
      .filter((id) => id.startsWith('ka_conv_'))
      .map((id) => id.replace('ka_conv_', ''));

    await (
      convIds.length > 0
        ? args.prisma.convention.updateMany({
            where: { id: { in: convIds } },
            data: { injectionCount: { increment: 1 } },
          })
        : Promise.resolve(null)
    ).catch((err) => {
      logger.warn('[kg] injection count increment failed (non-blocking)', {
        error: err instanceof Error ? err.message : 'unknown',
      });
    });

    const kgEventRows: {
      workspaceId: string;
      spaceId: string;
      type: 'INJECTION' | 'REINFORCEMENT';
      atomId: string;
      taskAtomId?: string;
      weight?: number;
    }[] = [];
    for (const atomId of injectedConventionIds) {
      kgEventRows.push({
        workspaceId,
        spaceId,
        type: 'INJECTION',
        atomId,
      });
    }
    for (const edge of appliedToEdges) {
      kgEventRows.push({
        workspaceId,
        spaceId,
        type: 'REINFORCEMENT',
        atomId: edge.atomId,
        taskAtomId,
        weight: edge.weight,
      });
    }
    if (kgEventRows.length > 0) {
      await args.prisma.kGEvent
        .createMany({ data: kgEventRows, skipDuplicates: false })
        .catch((err: unknown) => {
          logger.warn('[kg] kg_events insert failed (non-blocking)', {
            error: err instanceof Error ? err.message : 'unknown',
          });
        });
    }
  }

  if (projAtomIds.size > 0) {
    try {
      await this.mutateManifest({
        workspaceId,
        spaceId,
        writerType: 'reinforcement',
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
          const now = new Date().toISOString();
          let changed = false;
          const atoms = prev.atoms.map((atom) => {
            if (!projAtomIds.has(atom.id)) return atom;

            const contentTags = new Set(atom.tags);
            const overlap = jaccard(contentTags, completionTagSet);

            if (overlap >= 0.2) {
              changed = true;
              const newEdges = [...atom.edges];
              if (
                atom.type === 'run-outcome' &&
                injectedConventionIds.length > 0
              ) {
                for (const convId of injectedConventionIds) {
                  if (
                    !newEdges.some(
                      (e) => e.type === 'applied-in' && e.targetId === convId
                    )
                  ) {
                    newEdges.push({
                      targetId: convId,
                      type: 'applied-in' as const,
                      weight: round2(overlap),
                      createdAt: now,
                    });
                  }
                }
                if (newEdges.length > KG_LIMITS.MAX_EDGES_PER_ATOM) {
                  newEdges.sort((a, b) => b.weight - a.weight);
                  newEdges.length = KG_LIMITS.MAX_EDGES_PER_ATOM;
                }
              }
              return {
                ...atom,
                confidence: Math.min(0.95, atom.confidence + 0.05),
                lastAccessedAt: now,
                // Genuine reinforcement: moves the decay/expiry clock.
                lastReinforcedAt: now,
                edges: newEdges,
              };
            } else if (overlap === 0) {
              changed = true;
              return {
                ...atom,
                confidence: Math.max(0.3, atom.confidence - 0.02),
              };
            }
            return atom;
          });

          if (!changed) {
            return { next: prev, atomWrites: [], noChange: true };
          }
          return {
            next: { ...prev, atoms, updatedAt: now },
            atomWrites: [],
          };
        },
      });
    } catch (error) {
      logger.warn('[kg] reinforceFromCompletion space failed', {
        spaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}

/**
 * Accumulate the Experience-Layer outcome ledger: for every atom a run injected,
 * record how the run turned out (`polarity`, from real signals via
 * `deriveOutcomePolarity`), conditioned on the run's `taskClass`
 * (`classifyTaskContext`). Outcome-conditioned trust turns the win-rates into a
 * serving `trust` signal.
 *
 * Separate from `reinforceFromCompletion`, which returns early when `completionTags`
 * is empty (a reaped or tag-less run) yet the ledger must still record that loss;
 * this must not touch `confidence` or `lastReinforcedAt`. Gated by
 * `KG_OUTCOME_LEDGER_ENABLED` (default off). Swallow-on-fail like every KG hook.
 */
export async function applyOutcomeLedger(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    injectedAtomIds: string[];
    polarity: OutcomePolarity;
    taskClass: string;
  }
): Promise<void> {
  if (process.env.KG_OUTCOME_LEDGER_ENABLED === 'false') return; // default on; =false to disable
  const { workspaceId, spaceId, injectedAtomIds, polarity, taskClass } = args;
  if (injectedAtomIds.length === 0) return;

  const [wsLoaded, projLoaded] = await Promise.all([
    this.loadWorkspaceManifest(workspaceId).catch(() => null),
    this.loadManifest(workspaceId, spaceId).catch(() => null),
  ]);

  const wsAtomIds = new Set<string>();
  const projAtomIds = new Set<string>();
  for (const id of injectedAtomIds) {
    if (wsLoaded?.manifest.atoms.some((a) => a.id === id)) {
      wsAtomIds.add(id);
    } else if (projLoaded?.manifest.atoms.some((a) => a.id === id)) {
      projAtomIds.add(id);
    }
  }

  if (wsAtomIds.size > 0) {
    try {
      await this.mutateWorkspaceManifest({
        workspaceId,
        writerType: 'outcome-ledger-workspace',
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
          const now = new Date().toISOString();
          let changed = false;
          const atoms = prev.atoms.map((atom) => {
            if (!wsAtomIds.has(atom.id)) return atom;
            changed = true;
            return {
              ...atom,
              ledger: applyLedgerOutcome(atom.ledger, polarity, taskClass, now),
            };
          });
          if (!changed) {
            return { next: prev, atomWrites: [], noChange: true };
          }
          return {
            next: { ...prev, atoms, updatedAt: now },
            atomWrites: [],
          };
        },
      });
    } catch (error) {
      logger.warn('[kg] applyOutcomeLedger workspace failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  if (projAtomIds.size > 0) {
    try {
      await this.mutateManifest({
        workspaceId,
        spaceId,
        writerType: 'outcome-ledger',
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
          const now = new Date().toISOString();
          let changed = false;
          const atoms = prev.atoms.map((atom) => {
            if (!projAtomIds.has(atom.id)) return atom;
            changed = true;
            return {
              ...atom,
              ledger: applyLedgerOutcome(atom.ledger, polarity, taskClass, now),
            };
          });
          if (!changed) {
            return { next: prev, atomWrites: [], noChange: true };
          }
          return {
            next: { ...prev, atoms, updatedAt: now },
            atomWrites: [],
          };
        },
      });
    } catch (error) {
      logger.warn('[kg] applyOutcomeLedger space failed', {
        spaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}

/**
 * REVIEW_CATCH producer (the negative-signal loop). `KGEventType.REVIEW_CATCH` has a
 * read surface (`ContextOverviewService.getReviewCatchCounts`, the /context "Caught"
 * chip); this records a human removing or contradicting an injected rule as a
 * durable `KGEvent`. It applies no confidence penalty: every wired producer removes
 * the atom from the manifest, the strongest decay. Gated by
 * `KG_REVIEW_CATCH_ENABLED`, default on (the literal `'false'` disables it).
 * Swallow-on-fail, so telemetry never blocks the action. The flag gates the method,
 * not the producer: a producer that must ship dark needs its own flag. `atomId` is
 * the canonical KG atom id (`ka_conv_<id>`).
 */
export async function recordReviewCatch(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    atomId: string;
    spaceId?: string | null;
    reason: 'revoke' | 'contradiction-archive';
    metadata?: Prisma.InputJsonObject;
  }
): Promise<void> {
  if (process.env.KG_REVIEW_CATCH_ENABLED === 'false') return; // default on; =false to disable
  try {
    await this.prisma.kGEvent.create({
      data: {
        type: KGEventType.REVIEW_CATCH,
        workspaceId: args.workspaceId,
        spaceId: args.spaceId ?? null,
        atomId: args.atomId,
        metadata: { reason: args.reason, ...args.metadata },
      },
    });
  } catch (error) {
    logger.warn('[kg] recordReviewCatch failed (non-blocking)', {
      atomId: args.atomId,
      reason: args.reason,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}

/**
 * Positive-only "session usage" reinforcement.
 *
 * A free chat has no outcome (no merged PR, tests or labels), so
 * `reinforceFromCompletion`, which keys its credit on `completionTags` Jaccard, is a
 * no-op for it. This is the free-chat path: every injected atom that shaped an
 * engaged (2 or more exchanges) chat gets a modest `SESSION_USAGE_REINFORCE` (+0.02)
 * bump and a fresh `lastReinforcedAt`, with no penalty branch, no tag dependence and
 * no edges. It sits between the +0.01 retrieval touch and the +0.05 outcome credit.
 * Applied to the workspace manifest, and the space manifest when the space is
 * known. Gated by `KG_SESSION_CAPTURE_ENABLED`.
 */
export async function reinforceFromSessionUsage(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId?: string;
    atomIds: string[];
  }
): Promise<void> {
  if (process.env.KG_SESSION_CAPTURE_ENABLED === 'false') return; // default on; =false to disable
  await this.applyPositiveReinforce({ ...args, writerBase: 'session-usage' });
}

/**
 * Capture "anchor guard". When `record_learning` restates a
 * rule that already exists as a live atom (caught by `listLiveKnowledgeAtomsForWorkspace`
 * + Levenshtein match in the staging service), we reinforce that atom instead
 * of staging a near-duplicate. A re-record is corroboration, so it earns the
 * same positive-only `SESSION_USAGE_REINFORCE` bump as an engaged-session use.
 * No env flag of its own: the staging caller gates the whole branch behind
 * `KG_CAPTURE_DEDUPE_ENABLED`.
 */
export async function reinforceFromCaptureDedupe(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId?: string;
    atomIds: string[];
  }
): Promise<void> {
  await this.applyPositiveReinforce({
    ...args,
    writerBase: 'capture-dedupe',
  });
}

/**
 * Shared positive-only reinforcement core for the session-usage and
 * capture-dedupe paths: +`SESSION_USAGE_REINFORCE` (cap 0.95), stamps
 * `lastReinforcedAt` (genuine use for decay), no penalty branch, no tag
 * dependence, no edges. Applied to BOTH the workspace manifest (always) and
 * the space manifest (when the space is known) - each mutator only
 * touches atoms it actually holds. `writerBase` names the CAS writer for
 * debugging (`${base}-workspace` for the workspace pass, `${base}` for space).
 */
export async function applyPositiveReinforce(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId?: string;
    atomIds: string[];
    writerBase: 'session-usage' | 'capture-dedupe';
  }
): Promise<void> {
  const { workspaceId, spaceId, atomIds, writerBase } = args;
  if (atomIds.length === 0) return;

  const atomIdSet = new Set(atomIds);
  const bump = KG_LIMITS.SESSION_USAGE_REINFORCE;

  // An always-on atom is served on every bundle, so a bump for "it was in the served
  // set" would measure service, not usefulness. Skipping the bump also freezes
  // `lastReinforcedAt`, which is safe only because neither decay pass reaches these
  // atoms: `runDecayForSpace` mutates space manifests, and
  // `runProvisionalDecayForWorkspace` only archives `autoProvisional: true`
  // conventions. If either widens, add a matching decay exemption here.
  const isAlwaysOn = (atom: { alwaysInject?: boolean }): boolean =>
    atom.alwaysInject === true;

  const applyBump = <
    T extends { id: string; confidence: number; tags: string[] },
  >(
    atom: T,
    now: string
  ): T => ({
    ...atom,
    confidence: Math.min(0.95, atom.confidence + bump),
    lastAccessedAt: now,
    // A usage signal (engaged session), not a bare injection: moves the
    // decay/expiry clock just like `reinforceFromCompletion`.
    lastReinforcedAt: now,
  });

  try {
    await this.mutateWorkspaceManifest({
      workspaceId,
      writerType: `${writerBase}-workspace`,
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
        const now = new Date().toISOString();
        let changed = false;
        const atoms = prev.atoms.map((atom) => {
          if (!atomIdSet.has(atom.id)) return atom;
          if (isAlwaysOn(atom)) return atom;
          changed = true;
          return applyBump(atom, now);
        });
        if (!changed) return { next: prev, atomWrites: [], noChange: true };
        return { next: { ...prev, atoms, updatedAt: now }, atomWrites: [] };
      },
    });
  } catch (error) {
    logger.warn('[kg] applyPositiveReinforce workspace failed', {
      workspaceId,
      writerBase,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }

  if (!spaceId) return;

  try {
    await this.mutateManifest({
      workspaceId,
      spaceId,
      writerType: writerBase,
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
        const now = new Date().toISOString();
        let changed = false;
        const atoms = prev.atoms.map((atom) => {
          if (!atomIdSet.has(atom.id)) return atom;
          if (isAlwaysOn(atom)) return atom;
          changed = true;
          return applyBump(atom, now);
        });
        if (!changed) return { next: prev, atomWrites: [], noChange: true };
        return { next: { ...prev, atoms, updatedAt: now }, atomWrites: [] };
      },
    });
  } catch (error) {
    logger.warn('[kg] applyPositiveReinforce space failed', {
      spaceId,
      writerBase,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}

/**
 * Lean PG read of a workspace's live knowledge atoms (conventions, `Fact`,
 * memory-chunks: the kinds a recorded learning could duplicate). Used by the staging
 * service's dedup-vs-reinforce guard to decide whether a `record_learning` restates
 * something already live.
 *
 * Reads `kg_atoms` directly with a thin `select`: no body inlining of unrelated
 * atoms and no cross-manifest edges. `reverted: false` mirrors "present in the live
 * manifest", and `isSeed` atoms are excluded so demo content is never matched.
 * Independent of `KG_POSTGRES_READ`. An empty workspace returns `[]`.
 */
export async function listLiveKnowledgeAtomsForWorkspace(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<
  Array<{
    id: string;
    body: string;
    type: string;
    spaceId: string | null;
  }>
> {
  const rows = await this.prisma.kgAtom.findMany({
    where: {
      workspaceId,
      reverted: false,
      isSeed: false,
      type: { in: ['convention', STORED_FACT_ATOM_TYPE, 'memory-chunk'] },
    },
    select: { id: true, body: true, type: true, spaceId: true },
  });

  const result: Array<{
    id: string;
    body: string;
    type: string;
    spaceId: string | null;
  }> = [];
  for (const row of rows) {
    const entry = withSpaceNames(row.body) as unknown as ManifestEntry;
    const body = typeof entry?.body === 'string' ? entry.body : '';
    if (!body) continue;
    // Match the manifest atom id (the reinforce mutator keys on `atom.id`);
    // the dual-write keeps `row.id === entry.id`, with `row.id` as the guard.
    result.push({
      id: (typeof entry?.id === 'string' && entry.id) || row.id,
      body,
      type: row.type,
      spaceId: row.spaceId ?? null,
    });
  }
  return result;
}

/**
 * Recall-after-approve: of the approved captures (live convention, `Fact` and
 * memory-chunk atoms, the human or agent captured types, not auto atoms), how many
 * were injected into a session after they went live. It shows the
 * capture, approve, recall loop closes, and complements the capture scoreboard
 * (`getCaptureStats`).
 *
 * `atomCreatedAt` is the atom's own approval or creation time; the injection signal
 * is the first-message `SpawnInjectionLog` (mid-chat delta re-fires are not logged
 * there, so this is a floor, not a ceiling). `windowMs` omitted means all-time.
 */
export async function getRecallAfterApproveStats(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    windowMs?: number;
    now?: Date;
  }
): Promise<RecallAfterApproveStats> {
  const { workspaceId } = args;
  const now = args.now ?? new Date();
  const since =
    args.windowMs !== undefined
      ? new Date(now.getTime() - args.windowMs)
      : undefined;

  const rows = await this.prisma.kgAtom.findMany({
    where: {
      workspaceId,
      reverted: false,
      isSeed: false,
      type: { in: ['convention', STORED_FACT_ATOM_TYPE, 'memory-chunk'] },
      ...(since ? { atomCreatedAt: { gte: since } } : {}),
    },
    select: { id: true, atomCreatedAt: true, createdAt: true },
  });

  const approvedAtoms = rows.length;
  if (approvedAtoms === 0) {
    return { approvedAtoms: 0, recalledAtoms: 0, rate: null };
  }

  const latestInjection = await getLatestInjectionByAtom(
    this.prisma,
    workspaceId,
    rows.map((r) => r.id),
    since
  );

  let recalledAtoms = 0;
  for (const row of rows) {
    const injectedAt = latestInjection.get(row.id);
    if (!injectedAt) continue;
    // Recalled only if injected AFTER it went live (an injection that predates
    // approval can't be "recall of this rule").
    const approvedAt = row.atomCreatedAt ?? row.createdAt;
    if (injectedAt > approvedAt) recalledAtoms += 1;
  }

  return {
    approvedAtoms,
    recalledAtoms,
    rate: round2(recalledAtoms / approvedAtoms),
  };
}
