// Writes and revokes atoms: conventions, `Fact` rows, memory chunks and run outcomes.

import { createHash } from 'crypto';

import { ConflictEntityType, ConflictResolution } from '@prisma/client';

import { chunkMemoryFile, truncateAtomBody } from '@/lib/kg/atom-body';
import { type KgLedgerCause } from '@/lib/kg/corpus-ledger';
import { anchorsOnUpsert } from '@/lib/kg/path-anchors';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
  STORED_FACT_METRIC,
  STORED_FACT_REVOKE_WRITER,
  STORED_FACT_UPSERT_WRITER,
} from '@/lib/kg/stored-values';
import {
  KG_LIMITS,
  KG_STORE_PATHS,
  KG_SCHEMA_VERSION,
  isLegacySkillAtom,
  type AtomProvenance,
  type ConventionManifestEntry,
  type Edge,
  type KnowledgeManifest,
  type MemoryChunkManifestEntry,
  type ReplacedRule,
  type RunOutcomeManifestEntry,
  type FactManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
  isFactAtom,
  isMemoryChunkAtom,
  isRunOutcomeAtom,
  classBSeedConfidence,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

import { deriveScopeTags } from '../scope-tags';
import {
  shortReplacedBody,
  keptHelpKind,
  keptCard,
  keptActionGuard,
  titledBody,
} from './render';
import type { ManifestAdmit } from './storage';
import {
  jaccard,
  round2,
  dedupeByTriple,
  capEdges,
  applyEdgesBidirectionally,
  applyWorkspaceBidirectionalEdges,
} from './text';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

// ───────────────────────────── public API ─────────────────────────────

/**
 * Maintenance lever (corpus hygiene): flag specific atoms as demo / sample
 * / test content so they stop ranking into real injections. Unlike
 * `revertAtomForIssue` (which hard-prunes + cron-deletes), this is
 * non-destructive and reversible - it only toggles `isSeed`, leaving the atom
 * in place. Scans the workspace manifest and, when `spaceId` is given, the
 * matching space manifest. Returns the atom ids actually flipped.
 */
export async function markAtomsAsSeed(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId?: string | null;
    atomIds: string[];
    isSeed?: boolean;
  }
): Promise<{ marked: string[] }> {
  const { workspaceId, spaceId } = args;
  const isSeed = args.isSeed ?? true;
  const targetIds = new Set(args.atomIds);
  const marked: string[] = [];
  if (targetIds.size === 0) return { marked };

  const flagMatching = <T extends { id: string; isSeed?: boolean }>(
    atoms: T[]
  ): { atoms: T[]; changed: boolean } => {
    let changed = false;
    const next = atoms.map((a) => {
      if (!targetIds.has(a.id) || (a.isSeed ?? false) === isSeed) return a;
      changed = true;
      marked.push(a.id);
      return { ...a, isSeed } as T;
    });
    return { atoms: next, changed };
  };

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'mark-seed',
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
      const { atoms, changed } = flagMatching(prev.atoms);
      if (!changed) return { next: prev, atomWrites: [], noChange: true };
      return {
        next: { ...prev, atoms, updatedAt: new Date().toISOString() },
        atomWrites: [],
      };
    },
  });

  if (spaceId) {
    await this.mutateManifest({
      workspaceId,
      spaceId,
      writerType: 'mark-seed',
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
        const { atoms, changed } = flagMatching(prev.atoms);
        if (!changed) return { next: prev, atomWrites: [], noChange: true };
        return {
          next: { ...prev, atoms, updatedAt: new Date().toISOString() },
          atomWrites: [],
        };
      },
    });
  }

  logger.info('[kg] markAtomsAsSeed', {
    workspaceId,
    spaceId,
    requested: args.atomIds.length,
    marked: marked.length,
    isSeed,
  });
  return { marked };
}

/**
 * Revoke a run-outcome atom from a space manifest. Mirrors
 * `revokeConventionAtom` for the per-space manifest path. Used by
 * `reconcileSpaceAtoms` to prune atoms whose backing AgentRun row is gone or
 * does not qualify as a success.
 */
export async function revokeRunOutcomeAtom(
  this: KnowledgeGraphService,
  args: {
    agentRunId: string;
    spaceId: string;
    workspaceId: string;
  }
): Promise<void> {
  const { agentRunId, spaceId, workspaceId } = args;
  const atomId = `ka_run_${agentRunId}`;

  counter('kg.project.run_outcome.revoke_attempts', {
    workspaceId,
    spaceId,
  });

  await this.mutateManifest({
    workspaceId,
    spaceId,
    writerType: 'run-outcome-revoke',
    mutator: (prev) => {
      if (!prev) {
        return {
          next: prev as unknown as KnowledgeManifest,
          atomWrites: [],
          noChange: true,
        };
      }

      const existingIdx = prev.atoms.findIndex((a) => a.id === atomId);
      if (existingIdx < 0) {
        return { next: prev, atomWrites: [], noChange: true };
      }

      prev.atoms.splice(existingIdx, 1);
      for (const peer of prev.atoms) {
        peer.edges = peer.edges.filter((e) => e.targetId !== atomId);
      }
      prev.updatedAt = new Date().toISOString();

      return { next: prev, atomWrites: [] };
    },
  });

  counter('kg.project.run_outcome.revoked', { workspaceId, spaceId });
  logger.info('[kg] run-outcome atom revoked', {
    agentRunId,
    workspaceId,
    spaceId,
    atomId,
  });
}

// ─────────────── workspace atom operations (v2) ───────────────

export async function upsertConventionAtom(
  this: KnowledgeGraphService,
  args: {
    conventionId: string;
    body: string;
    category: string;
    scopeLevel: string;
    workspaceId: string;
    spaceId?: string | null;
    // The multi-target list, mirrored from `Convention.spaceIds`.
    // One `scope:project:` tag per entry; `spaceId` is unioned in so a row
    // written before the column existed keeps its single target.
    spaceIds?: readonly string[] | null;
    // Originating capture kind - propagated into the manifest entry + atom
    // markdown so injection-side code can render "Pattern"/"Gotcha"/etc and
    // tag-aware retrieval can differentiate.
    kind?: 'CONVENTION' | 'PATTERN' | 'GOTCHA' | 'PREFERENCE' | null;
    // The originating user, from Recommendation.originatorId.
    //
    // It narrows nothing: `PREFERENCE` is not a `LearningKind`, and
    // `deriveScopeTags` ignores this field. Kept as ATTRIBUTION (who captured
    // the rule) and nothing more. Reach is workspace or space, never person.
    originatorId?: string | null;
    // Connector source/citation, copied
    // from the approved Recommendation. Absent for internally-sourced rows.
    provenance?: AtomProvenance | null;
    // Optional expiry horizon
    // (ISO), copied from the row. Absent for the ordinary durable rule.
    expiresAt?: string | null;
    // `true` = the row is an unproven auto-inserted shared
    // convention (Tier B/C). Mirrored from `Convention.autoProvisional` onto the
    // manifest entry so recall can down-weight it and the provisional-decay pass
    // can find it. Every upsert path (approve, entity-hook, reconcile, backfill)
    // passes the row's current value; a re-upsert that omits it preserves the
    // existing marker (never silently clears a provisional atom). Absent = false.
    autoProvisional?: boolean;
    // Always-on directive, mirrored from `Convention.alwaysInject` onto the
    // manifest entry so recall can force-include it past the relevance floor.
    // Callers pass the row's current value; omitted → preserve existing (a
    // re-derive must not silently flip a standing rule off). Absent = false.
    alwaysInject?: boolean;
  },
  /**
   * Asked under the scope's advisory lock, right
   * before the write. `false` skips it. The outbox uses it so an upsert never
   * lands after the archive that should have stopped it (and a revoke never
   * lands after the restore that should have stopped it).
   */
  opts: { admit?: ManifestAdmit } = {}
): Promise<void> {
  const {
    conventionId,
    body,
    category,
    scopeLevel,
    workspaceId,
    spaceId,
    spaceIds,
    kind,
    originatorId,
    provenance,
    expiresAt,
    autoProvisional,
    alwaysInject,
  } = args;
  const atomId = `ka_conv_${conventionId}`;

  // No MIN_BODY_CHARS gate here: conventions are human-curated rows that already
  // pass `body.min(5)` API validation. Dropping short bodies would leave a row ACTIVE
  // in Postgres but missing from the manifest, with no recovery loop. The same
  // applies to the `Fact` upsert below. The floor still applies to
  // auto-extracted chunks (memory-chunk, doc), where noise filtering matters.

  counter('kg.workspace.convention.upsert_attempts', { workspaceId });

  const tags = this.deriveConventionTags({
    body,
    category,
    scopeLevel,
    spaceId,
    spaceIds,
    kind,
    originatorId,
  });
  const now = new Date().toISOString();
  const storeKey = KG_STORE_PATHS.workspaceAtom(workspaceId, atomId);
  const truncatedBody = truncateAtomBody(body);
  // Embed the prose body best-effort BEFORE the sync
  // mutator; on failure the mutator preserves any prior vector.
  const embedded = await this.embedAtomBody(truncatedBody, workspaceId);
  const replaces = await this.readReplacedRule(workspaceId, conventionId);

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'convention-upsert',
    ...(opts.admit ? { admit: opts.admit } : {}),
    mutator: (prev) => {
      const manifest: WorkspaceKnowledgeManifest = prev ?? {
        schemaVersion: KG_SCHEMA_VERSION,
        workspaceId,
        updatedAt: now,
        atoms: [],
      };

      const existingIdx = manifest.atoms.findIndex(
        (a) =>
          a.type === 'convention' &&
          (a as ConventionManifestEntry).conventionId === conventionId
      );

      const newEntry: ConventionManifestEntry = {
        schemaVersion: KG_SCHEMA_VERSION,
        id: atomId,
        workspaceId,
        type: 'convention',
        conventionId,
        kind: kind ?? null,
        tags,
        body: truncatedBody,
        confidence:
          existingIdx >= 0 ? manifest.atoms[existingIdx].confidence : 0.85,
        reverted: false,
        edges: [],
        created: existingIdx >= 0 ? manifest.atoms[existingIdx].created : now,
        lastAccessedAt: now,
        // The provisional-decay pass keys staleness on `lastReinforcedAt`, so preserve it
        // on re-upsert (like `created` / `autoProvisional`). A plain re-derive of the atom
        // (an edit-driven CONVENTION_UPSERT, a reconcile heal, a connector redelivery) is
        // not a genuine reinforcement and must not reset the earn-or-die clock; only
        // `reinforceFromCompletion` bumps it. Fresh atoms start at `now`.
        lastReinforcedAt:
          existingIdx >= 0 ? manifest.atoms[existingIdx].lastReinforcedAt : now,
        // The serve clock survives a re-upsert for the same reason:
        // a re-derive is not a serve, and dropping the stamp would archive a
        // rule agents are pulling at the next Sunday run.
        lastServedAt:
          existingIdx >= 0
            ? manifest.atoms[existingIdx].lastServedAt
            : undefined,
        storeKey,
        // Provenance is immutable origin info - keep the original on re-upsert.
        provenance:
          provenance ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].provenance
            : undefined),
        // A fresh vector wins; on embed failure preserve
        // any prior one (never strip on a transient failure). A truly-missing
        // vector is filled by the backfill/reconcile job.
        embedding:
          embedded.embedding ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].embedding
            : undefined),
        embeddingModel:
          embedded.embeddingModel ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].embeddingModel
            : undefined),
        // A fresh explicit horizon wins; otherwise preserve any prior
        // one (a connector redelivery carries the same horizon either way).
        expiresAt:
          expiresAt ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].expiresAt
            : undefined),
        // The marker is monotonic: graduation (true to false, in
        // `reinforceFromCompletion`) is one-way, so once an atom's marker is cleared no
        // re-upsert may re-provisionalize it. Otherwise a stale CONVENTION_UPSERT whose
        // snapshotted payload still carries autoProvisional=true could drain after a
        // graduation and regress the atom to 0.7× recall. A still-provisional atom keeps
        // the passed value; a fresh atom starts from it (default false).
        autoProvisional:
          existingIdx >= 0 &&
          manifest.atoms[existingIdx].autoProvisional === false
            ? false
            : (autoProvisional ??
              (existingIdx >= 0
                ? manifest.atoms[existingIdx].autoProvisional
                : false)),
        // Always-on marker - the row is authoritative, so a passed value wins
        // (a toggle false→true or true→false must take effect); an omitted
        // value preserves the existing marker; a fresh atom defaults false.
        alwaysInject:
          alwaysInject ??
          (existingIdx >= 0 ? manifest.atoms[existingIdx].alwaysInject : false),
        // `replaces` is read from the conflicts table on every upsert, so it is
        // never a stale copy of a previous write.
        ...(replaces ? { replaces } : {}),
        // See `keptHelpKind`.
        ...keptHelpKind(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
        // See `keptCard`.
        ...keptCard(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
        // See `keptActionGuard`.
        ...keptActionGuard(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
        // Path anchors: kept while the body stands, derived when it is new.
        ...anchorsOnUpsert(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
      };

      const peers = manifest.atoms.filter(
        (a) => a.id !== atomId && !a.reverted
      );
      const tagOverlapEdges = this.computeWorkspaceEdges(newEntry, peers);
      newEntry.edges = capEdges(tagOverlapEdges);
      // Attach the source-control PR pointer edge (appended past the cap;
      // there is at most one, and it is the graph link to the originating PR).
      const prEdge = this.connectorPrEdge(newEntry.provenance, now);
      if (prEdge) newEntry.edges.push(prEdge);

      if (existingIdx >= 0) {
        manifest.atoms[existingIdx] = newEntry;
      } else {
        manifest.atoms.push(newEntry);
      }

      const peersWithBackRefs = applyWorkspaceBidirectionalEdges(
        newEntry,
        manifest.atoms.filter((a) => a.id !== atomId)
      );
      for (const updated of peersWithBackRefs) {
        const peerIdx = manifest.atoms.findIndex((a) => a.id === updated.id);
        if (peerIdx >= 0) manifest.atoms[peerIdx] = updated;
      }

      manifest.updatedAt = now;

      const kindLine = kind ? `\nkind: ${kind.toLowerCase()}` : '';
      const expiresLine = newEntry.expiresAt
        ? `\nexpiresAt: ${newEntry.expiresAt}`
        : '';
      const atomMd = `---\nid: ${atomId}\ntype: convention${kindLine}\nconventionId: ${conventionId}\ntags: ${tags.join(', ')}\nconfidence: ${newEntry.confidence}${expiresLine}\n---\n${truncatedBody}`;

      return {
        next: manifest,
        atomWrites: [{ key: storeKey, body: atomMd }],
      };
    },
  });

  // The atom is committed; the vector may not be. An empty `embedded` on a non-empty
  // body means the embed failed. Hand it to the outbox: the worker is already running
  // (poll, backoff, attempt cap) and the retry re-checks `atomNeedsEmbedding` under
  // the CAS load, so it is idempotent and a concurrent write that already supplied a
  // vector makes it a no-op.
  if (truncatedBody.trim().length > 0 && !embedded.embedding) {
    await this.enqueueEmbedRetry({
      workspaceId,
      atomId,
      spaceId: null,
    });
  }

  counter('kg.workspace.convention.upserted', { workspaceId });
  logger.info('[kg] convention atom upserted', {
    conventionId,
    workspaceId,
    atomId,
  });
}

/**
 * The rule this convention replaced, from the newest settled conflict
 * it won that archived a loser. Both writers of such a row (an approval that
 * supersedes, and an owner's keep-new or merge) write it in the transaction
 * that mints the winner, and this upsert drains from the outbox after that
 * commit, so the row is always there to read.
 */
export async function readReplacedRule(
  this: KnowledgeGraphService,
  workspaceId: string,
  conventionId: string
): Promise<ReplacedRule | null> {
  const conflict = await this.prisma.atomConflict.findFirst({
    where: {
      workspaceId,
      challengerId: conventionId,
      resolution: {
        in: [ConflictResolution.KEEP_CHALLENGER, ConflictResolution.MERGED],
      },
      supersededAtomId: { not: null },
    },
    orderBy: { detectedAt: 'desc' },
    select: {
      supersededAtomId: true,
      entityType: true,
      resolvedAt: true,
      detectedAt: true,
    },
  });
  if (!conflict?.supersededAtomId) return null;
  // The rule a correction replaced may be a fact.
  const where = { id: conflict.supersededAtomId, workspaceId };
  const loserBody =
    conflict.entityType === ConflictEntityType.FACT
      ? (
          await this.prisma.fact.findFirst({
            where,
            select: { content: true },
          })
        )?.content
      : (
          await this.prisma.convention.findFirst({
            where,
            select: { body: true },
          })
        )?.body;
  if (loserBody === undefined) return null;
  return {
    body: shortReplacedBody(loserBody),
    // An approval that supersedes settles at once and never stamps
    // `resolvedAt`; its detection is the moment it was approved.
    since: (conflict.resolvedAt ?? conflict.detectedAt).toISOString(),
  };
}

export async function revokeConventionAtom(
  this: KnowledgeGraphService,
  args: {
    conventionId: string;
    workspaceId: string;
    /**
     * Why this rule is leaving recall, from the site that knows. Rides
     * the `CONVENTION_REVOKE` outbox payload, so a queued revoke keeps its
     * reason across the drain. Absent, so `unspecified`, never `human`.
     */
    cause?: KgLedgerCause;
  },
  /**
   * Asked under the scope's advisory lock, right
   * before the write. `false` skips it. The outbox uses it so an upsert never
   * lands after the archive that should have stopped it (and a revoke never
   * lands after the restore that should have stopped it).
   */
  opts: { admit?: ManifestAdmit } = {}
): Promise<void> {
  const { conventionId, workspaceId, cause } = args;
  const atomId = `ka_conv_${conventionId}`;

  counter('kg.workspace.convention.revoke_attempts', { workspaceId });

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'convention-revoke',
    ...(opts.admit ? { admit: opts.admit } : {}),
    ...(cause ? { ledgerCause: cause } : {}),
    mutator: (prev) => {
      if (!prev)
        return {
          next: prev as unknown as WorkspaceKnowledgeManifest,
          atomWrites: [],
          noChange: true,
        };

      const existingIdx = prev.atoms.findIndex((a) => a.id === atomId);
      if (existingIdx < 0)
        return { next: prev, atomWrites: [], noChange: true };

      prev.atoms.splice(existingIdx, 1);

      for (const peer of prev.atoms) {
        peer.edges = peer.edges.filter((e) => e.targetId !== atomId);
      }

      prev.updatedAt = new Date().toISOString();

      return { next: prev, atomWrites: [] };
    },
  });

  counter('kg.workspace.convention.revoked', { workspaceId });
  logger.info('[kg] convention atom revoked', {
    conventionId,
    workspaceId,
    atomId,
  });
}

/**
 * The `CONVENTION_GRADUATE` outbox consumer. Durably flips
 * `Convention.autoProvisional` to false for a convention that graduated (earned a
 * genuine reinforcement in `reinforceFromCompletion`, which already cleared the
 * manifest marker inline). The column is the queryable source of truth for the
 * provisional-decay drift guard and the /context badge, so the flip goes through
 * the retrying outbox. Guarded on `autoProvisional: true`, so it is idempotent (a
 * retry, or a graduation racing a human archive, is a 0-row no-op) and can never
 * re-provisionalize a graduated or human-curated atom.
 */
export async function graduateConventionAtom(
  this: KnowledgeGraphService,
  args: {
    conventionId: string;
    workspaceId: string;
  }
): Promise<void> {
  const { conventionId, workspaceId } = args;
  const res = await this.prisma.convention.updateMany({
    where: { id: conventionId, workspaceId, autoProvisional: true },
    data: { autoProvisional: false },
  });
  if (res.count > 0) {
    counter('kg.workspace.convention.graduated', { workspaceId });
    logger.info('[kg] provisional convention graduated (column flipped)', {
      conventionId,
      workspaceId,
    });
  }
}

export function deriveConventionTags(
  this: KnowledgeGraphService,
  args: {
    body: string;
    category: string;
    scopeLevel: string;
    spaceId?: string | null;
    // The multi-target list. A convention applies to space P iff
    // scopeLevel=WORKSPACE OR P ∈ spaceIds; `spaceId` mirrors the first entry
    // for single-field readers and is unioned in for a row that carries no array.
    // One `scope:project:` tag per target.
    spaceIds?: readonly string[] | null;
    kind?: 'CONVENTION' | 'PATTERN' | 'GOTCHA' | 'PREFERENCE' | null;
    // The capturing user.
    //
    // Accepted and IGNORED, like `kind` beside it. `deriveScopeTags`, which
    // is what this function delegates reach to, does not read it. Every atom
    // this writes is workspace- or space-scoped.
    originatorId?: string | null;
  }
): string[] {
  const out: string[] = [];

  const categoryTag = this.normalizeTag(args.category);
  if (categoryTag) out.push(categoryTag);

  for (const t of this.extractTitleTags(args.body)) {
    out.push(t);
  }

  const deduped = Array.from(new Set(out.filter(Boolean)));
  const contentTags = deduped.slice(0, KG_LIMITS.MAX_TAGS_PER_ATOM);

  // One precedence function, four callers. The personal
  // rung, the fail-closed sentinel and the multi-target list are all decided
  // in `./scope-tags`, beside the filter that reads them.
  const scopeTags = deriveScopeTags(args);

  const kindTag = args.kind ? `kind:${args.kind.toLowerCase()}` : null;

  return [...contentTags, ...scopeTags, ...(kindTag ? [kindTag] : [])];
}

export function computeWorkspaceEdges(
  this: KnowledgeGraphService,
  newEntry: WorkspaceManifestEntry,
  peers: WorkspaceManifestEntry[]
): Edge[] {
  const edges: Edge[] = [];
  const createdAt = new Date().toISOString();
  const newTagSet = new Set(
    newEntry.tags.filter((t) => !t.startsWith('scope:'))
  );

  for (const peer of peers) {
    if (peer.id === newEntry.id) continue;
    if (peer.reverted) continue;

    const peerTags = new Set(peer.tags.filter((t) => !t.startsWith('scope:')));
    const tagJaccardScore = jaccard(newTagSet, peerTags);
    if (tagJaccardScore >= KG_LIMITS.TAG_OVERLAP_THRESHOLD) {
      edges.push({
        targetId: peer.id,
        type: 'tag-overlap',
        weight: round2(tagJaccardScore),
        createdAt,
      });
    }
  }

  return dedupeByTriple(edges);
}

/**
 * Splice every leftover skill atom out of the workspace manifest in one
 * write, and the edges pointing at them. Returns how many it removed.
 */
export async function revokeLegacySkillAtoms(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<number> {
  let removed = 0;
  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'legacy-skill-revoke',
    ledgerCause: 'type-retired',
    mutator: (prev) => {
      removed = 0;
      if (!prev)
        return {
          next: prev as unknown as WorkspaceKnowledgeManifest,
          atomWrites: [],
          noChange: true,
        };
      const retiredIds = new Set(
        prev.atoms.filter((a) => isLegacySkillAtom(a)).map((a) => a.id)
      );
      if (retiredIds.size === 0)
        return { next: prev, atomWrites: [], noChange: true };
      prev.atoms = prev.atoms.filter((a) => !retiredIds.has(a.id));
      for (const peer of prev.atoms) {
        peer.edges = peer.edges.filter((e) => !retiredIds.has(e.targetId));
      }
      prev.updatedAt = new Date().toISOString();
      removed = retiredIds.size;
      return { next: prev, atomWrites: [] };
    },
  });
  return removed;
}

// ─────────────── Fact atom operations (v2) ───────────────

export async function upsertFactAtom(
  this: KnowledgeGraphService,
  args: {
    [STORED_FACT_ID_KEY]: string;
    name: string;
    content: string;
    type: string;
    category: string;
    scopeLevel: string;
    workspaceId: string;
    spaceId?: string | null;
    // Connector source/citation, so `renderCitation` prints the " - via Slack …"
    // line for a Slack-sourced fact.
    provenance?: AtomProvenance | null;
    // Optional expiry horizon (ISO), copied from the row.
    expiresAt?: string | null;
    // Mirrored from `Fact.autoProvisional`, with
    // `upsertConventionAtom`'s contract: callers pass the row's value, an
    // omitted value preserves the atom's marker, and a cleared marker is never
    // set again by a stale payload.
    autoProvisional?: boolean;
  },
  /**
   * Asked under the scope's advisory lock, right
   * before the write. `false` skips it. The outbox uses it so an upsert never
   * lands after the archive that should have stopped it (and a revoke never
   * lands after the restore that should have stopped it).
   */
  opts: { admit?: ManifestAdmit } = {}
): Promise<void> {
  const {
    [STORED_FACT_ID_KEY]: factId,
    name,
    content,
    type,
    category,
    scopeLevel,
    workspaceId,
    spaceId,
    provenance,
    expiresAt,
    autoProvisional,
  } = args;
  const atomId = `ka_tmem_${factId}`;
  const rawBody = titledBody(name, content);

  // See `upsertConventionAtom` - no length floor for human-curated rows.

  counter(`${STORED_FACT_METRIC}.upsert_attempts`, { workspaceId });

  const derivedTags = this.deriveFactTags({
    name,
    content,
    type,
    category,
    scopeLevel,
    spaceId,
  });
  const now = new Date().toISOString();
  const storeKey = KG_STORE_PATHS.workspaceAtom(workspaceId, atomId);
  const truncatedBody = truncateAtomBody(rawBody);
  // Embed the prose body best-effort before the mutator.
  const embedded = await this.embedAtomBody(truncatedBody, workspaceId);

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: STORED_FACT_UPSERT_WRITER,
    ...(opts.admit ? { admit: opts.admit } : {}),
    mutator: (prev) => {
      const manifest: WorkspaceKnowledgeManifest = prev ?? {
        schemaVersion: KG_SCHEMA_VERSION,
        workspaceId,
        updatedAt: now,
        atoms: [],
      };

      const existingIdx = manifest.atoms.findIndex(
        (a) =>
          isFactAtom(a) &&
          (a as FactManifestEntry)[STORED_FACT_ID_KEY] === factId
      );

      const newEntry: FactManifestEntry = {
        schemaVersion: KG_SCHEMA_VERSION,
        id: atomId,
        workspaceId,
        type: STORED_FACT_ATOM_TYPE,
        [STORED_FACT_ID_KEY]: factId,
        tags: derivedTags,
        body: truncatedBody,
        confidence:
          existingIdx >= 0 ? manifest.atoms[existingIdx].confidence : 0.85,
        reverted: false,
        edges: [],
        created: existingIdx >= 0 ? manifest.atoms[existingIdx].created : now,
        lastAccessedAt: now,
        // Preserved on re-upsert, as `upsertConventionAtom` does: an
        // edit, an approval or a `kg-backfill facts` run re-derives the
        // atom and is not a reinforcement, so it must not reset the staleness
        // expiry clock. Only the usage paths move it. Fresh atoms start at `now`.
        lastReinforcedAt:
          existingIdx >= 0 ? manifest.atoms[existingIdx].lastReinforcedAt : now,
        // The serve clock survives for the same reason, as in
        // `upsertConventionAtom`. Dropping it here would let any edit, approval
        // or `kg-backfill facts` run reset a memory's serve clock to
        // absent, so a memory agents are pulling would look untouched to every
        // pass that reads it.
        lastServedAt:
          existingIdx >= 0
            ? manifest.atoms[existingIdx].lastServedAt
            : undefined,
        storeKey,
        // Provenance is immutable origin info - keep the original on re-upsert.
        provenance:
          provenance ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].provenance
            : undefined),
        // Fresh vector wins; preserve prior on failure.
        embedding:
          embedded.embedding ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].embedding
            : undefined),
        embeddingModel:
          embedded.embeddingModel ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].embeddingModel
            : undefined),
        // A fresh explicit horizon wins; otherwise preserve any prior one.
        expiresAt:
          expiresAt ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].expiresAt
            : undefined),
        // Monotonic, as in `upsertConventionAtom`: once a person cleared the
        // trial, a payload snapshotted before that cannot put it back.
        autoProvisional:
          existingIdx >= 0 &&
          manifest.atoms[existingIdx].autoProvisional === false
            ? false
            : (autoProvisional ??
              (existingIdx >= 0
                ? manifest.atoms[existingIdx].autoProvisional
                : false)),
        // See `keptHelpKind`.
        ...keptHelpKind(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
        // See `keptCard`.
        ...keptCard(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
        // See `keptActionGuard`.
        ...keptActionGuard(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
        // Path anchors: kept while the body stands, derived when it is new.
        ...anchorsOnUpsert(
          existingIdx >= 0 ? manifest.atoms[existingIdx] : undefined,
          truncatedBody
        ),
      };

      const peers = manifest.atoms.filter(
        (a) => a.id !== atomId && !a.reverted
      );
      newEntry.edges = capEdges(this.computeWorkspaceEdges(newEntry, peers));
      // Attach the source-control PR pointer edge (appended past the cap;
      // there is at most one, and it is the graph link to the originating PR).
      const prEdge = this.connectorPrEdge(newEntry.provenance, now);
      if (prEdge) newEntry.edges.push(prEdge);

      if (existingIdx >= 0) {
        manifest.atoms[existingIdx] = newEntry;
      } else {
        manifest.atoms.push(newEntry);
      }

      const peersWithBackRefs = applyWorkspaceBidirectionalEdges(
        newEntry,
        manifest.atoms.filter((a) => a.id !== atomId)
      );
      for (const updated of peersWithBackRefs) {
        const peerIdx = manifest.atoms.findIndex((a) => a.id === updated.id);
        if (peerIdx >= 0) manifest.atoms[peerIdx] = updated;
      }

      manifest.updatedAt = now;

      const expiresLine = newEntry.expiresAt
        ? `\nexpiresAt: ${newEntry.expiresAt}`
        : '';
      const atomMd = `---\nid: ${atomId}\ntype: ${STORED_FACT_ATOM_TYPE}\n${STORED_FACT_ID_KEY}: ${factId}\ntags: ${derivedTags.join(', ')}\nconfidence: ${newEntry.confidence}${expiresLine}\n---\n${truncatedBody}`;

      return { next: manifest, atomWrites: [{ key: storeKey, body: atomMd }] };
    },
  });

  // The atom is committed; the vector may not be. An empty `embedded` on a non-empty
  // body means the embed failed. Hand it to the outbox: the worker is already running
  // (poll, backoff, attempt cap) and the retry re-checks `atomNeedsEmbedding` under
  // the CAS load, so it is idempotent and a concurrent write that already supplied a
  // vector makes it a no-op.
  if (truncatedBody.trim().length > 0 && !embedded.embedding) {
    await this.enqueueEmbedRetry({
      workspaceId,
      atomId,
      spaceId: null,
    });
  }

  counter(`${STORED_FACT_METRIC}.upserted`, { workspaceId });
  logger.info('[kg] fact atom upserted', {
    factId,
    workspaceId,
    atomId,
  });
}

export async function revokeFactAtom(
  this: KnowledgeGraphService,
  args: {
    [STORED_FACT_ID_KEY]: string;
    workspaceId: string;
    /** Why the memory is leaving recall; see `revokeConventionAtom`. */
    cause?: KgLedgerCause;
  },
  /**
   * Asked under the scope's advisory lock, right
   * before the write. `false` skips it. The outbox uses it so an upsert never
   * lands after the archive that should have stopped it (and a revoke never
   * lands after the restore that should have stopped it).
   */
  opts: { admit?: ManifestAdmit } = {}
): Promise<void> {
  const { [STORED_FACT_ID_KEY]: factId, workspaceId, cause } = args;
  const atomId = `ka_tmem_${factId}`;

  counter(`${STORED_FACT_METRIC}.revoke_attempts`, { workspaceId });

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: STORED_FACT_REVOKE_WRITER,
    ...(opts.admit ? { admit: opts.admit } : {}),
    ...(cause ? { ledgerCause: cause } : {}),
    mutator: (prev) => {
      if (!prev)
        return {
          next: prev as unknown as WorkspaceKnowledgeManifest,
          atomWrites: [],
          noChange: true,
        };
      const existingIdx = prev.atoms.findIndex((a) => a.id === atomId);
      if (existingIdx < 0)
        return { next: prev, atomWrites: [], noChange: true };

      prev.atoms.splice(existingIdx, 1);
      for (const peer of prev.atoms) {
        peer.edges = peer.edges.filter((e) => e.targetId !== atomId);
      }
      prev.updatedAt = new Date().toISOString();
      return { next: prev, atomWrites: [] };
    },
  });

  counter(`${STORED_FACT_METRIC}.revoked`, { workspaceId });
  logger.info('[kg] fact atom revoked', {
    factId,
    workspaceId,
    atomId,
  });
}

export function deriveFactTags(
  this: KnowledgeGraphService,
  args: {
    name: string;
    content: string;
    type: string;
    category: string;
    scopeLevel: string;
    spaceId?: string | null;
  }
): string[] {
  const out: string[] = [];

  const typeTag = this.normalizeTag(args.type);
  if (typeTag) out.push(typeTag);

  const categoryTag = this.normalizeTag(args.category);
  if (categoryTag) out.push(categoryTag);

  for (const t of this.extractTitleTags(args.name)) {
    out.push(t);
  }

  const deduped = Array.from(new Set(out.filter(Boolean)));
  const contentTags = deduped.slice(0, KG_LIMITS.MAX_TAGS_PER_ATOM);

  return [...contentTags, ...deriveScopeTags(args)];
}

// ─────────────── memory-chunk atom operations (v2) ───────────────

export async function upsertMemoryChunkAtoms(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    scope: string;
    repoSlug?: string;
    fileName: string;
    content: string;
    filePath: string;
    scopeLevel?: string;
    spaceId?: string | null;
  }
): Promise<void> {
  const { workspaceId, scope, repoSlug, fileName, content, filePath } = args;
  const chunks = chunkMemoryFile(content);

  if (chunks.length === 0) {
    logger.info('[kg] memory file produced no valid chunks, skipping', {
      filePath,
    });
    return;
  }

  counter('kg.workspace.memory_chunk.upsert_attempts', { workspaceId });

  const fileHash = createHash('sha256')
    .update(filePath)
    .digest('hex')
    .slice(0, 12);
  const now = new Date().toISOString();
  // Batch-embed the chunks before the mutator (chunks
  // are rebuilt wholesale on re-upsert, so there's no prior vector to keep).
  const chunkEmbeddings = await this.embedAtomBodies(
    chunks.map((c) => c.text),
    workspaceId
  );

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'memory-chunk-upsert',
    mutator: (prev) => {
      const manifest: WorkspaceKnowledgeManifest = prev ?? {
        schemaVersion: KG_SCHEMA_VERSION,
        workspaceId,
        updatedAt: now,
        atoms: [],
      };

      const staleFilePaths = new Set([filePath]);

      const removedIds = new Set<string>();
      manifest.atoms = manifest.atoms.filter((a) => {
        if (
          isMemoryChunkAtom(a) &&
          staleFilePaths.has((a as MemoryChunkManifestEntry).filePath)
        ) {
          removedIds.add(a.id);
          return false;
        }
        return true;
      });

      for (const peer of manifest.atoms) {
        peer.edges = peer.edges.filter(
          (e) =>
            !e.targetId.startsWith(`ka_mem_${fileHash}_`) &&
            !removedIds.has(e.targetId)
        );
      }

      const newEntries: MemoryChunkManifestEntry[] = [];
      const atomWrites: Array<{ key: string; body: string }> = [];

      for (let i = 0; i < chunks.length; i++) {
        // Numbered by the chunk's slot, not its array position: a heading that is not a
        // chunk leaves a gap, so no section inherits the citation history of the atom that
        // sat before it.
        const { text: chunkText, index: chunkIndex } = chunks[i];
        const atomId = `ka_mem_${fileHash}_${chunkIndex}`;
        const storeKey = KG_STORE_PATHS.workspaceAtom(workspaceId, atomId);
        const chunkTags = this.deriveMemoryChunkTags({
          scope,
          fileName,
          repoSlug,
          chunkText,
          scopeLevel: args.scopeLevel,
          spaceId: args.spaceId,
        });

        const entry: MemoryChunkManifestEntry = {
          schemaVersion: KG_SCHEMA_VERSION,
          id: atomId,
          workspaceId,
          type: 'memory-chunk',
          filePath,
          chunkIndex,
          tags: chunkTags,
          body: truncateAtomBody(chunkText),
          confidence: 0.8,
          reverted: false,
          edges: [],
          created: now,
          lastAccessedAt: now,
          lastReinforcedAt: now,
          // Per-chunk semantic vector (best-effort).
          embedding: chunkEmbeddings[i]?.embedding,
          embeddingModel: chunkEmbeddings[i]?.embeddingModel,
          storeKey,
        };

        newEntries.push(entry);
        atomWrites.push({
          key: storeKey,
          body: `---\nid: ${atomId}\ntype: memory-chunk\nfilePath: ${filePath}\nchunkIndex: ${chunkIndex}\ntags: ${chunkTags.join(', ')}\nconfidence: 0.80\n---\n${entry.body}`,
        });
      }

      for (const entry of newEntries) {
        const siblingEdges: Edge[] = newEntries
          .filter((s) => s.id !== entry.id)
          .map((s) => ({
            targetId: s.id,
            type: 'related-to' as const,
            weight: 0.5,
            createdAt: now,
          }));

        const nonChunkPeers = manifest.atoms.filter(
          (a) => a.id !== entry.id && !a.reverted
        );
        const tagOverlapEdges = this.computeWorkspaceEdges(
          entry,
          nonChunkPeers
        );

        entry.edges = capEdges([...siblingEdges, ...tagOverlapEdges]);
      }

      manifest.atoms.push(...newEntries);

      for (const entry of newEntries) {
        const peersWithBackRefs = applyWorkspaceBidirectionalEdges(
          entry,
          manifest.atoms.filter((a) => a.id !== entry.id)
        );
        for (const updated of peersWithBackRefs) {
          const peerIdx = manifest.atoms.findIndex((a) => a.id === updated.id);
          if (peerIdx >= 0) manifest.atoms[peerIdx] = updated;
        }
      }

      manifest.updatedAt = now;
      return { next: manifest, atomWrites };
    },
  });

  counter('kg.workspace.memory_chunk.upserted', {
    workspaceId,
    count: chunks.length,
  });
  logger.info('[kg] memory-chunk atoms upserted', {
    filePath,
    workspaceId,
    chunkCount: chunks.length,
  });
}

export async function revokeMemoryChunkAtoms(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    filePath: string;
  }
): Promise<void> {
  const { workspaceId, filePath } = args;
  const fileHash = createHash('sha256')
    .update(filePath)
    .digest('hex')
    .slice(0, 12);

  counter('kg.workspace.memory_chunk.revoke_attempts', { workspaceId });

  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'memory-chunk-revoke',
    mutator: (prev) => {
      if (!prev)
        return {
          next: prev as unknown as WorkspaceKnowledgeManifest,
          atomWrites: [],
          noChange: true,
        };

      const before = prev.atoms.length;
      prev.atoms = prev.atoms.filter(
        (a) =>
          !(
            isMemoryChunkAtom(a) &&
            (a as MemoryChunkManifestEntry).filePath === filePath
          )
      );
      if (prev.atoms.length === before)
        return { next: prev, atomWrites: [], noChange: true };

      for (const peer of prev.atoms) {
        peer.edges = peer.edges.filter(
          (e) => !e.targetId.startsWith(`ka_mem_${fileHash}_`)
        );
      }

      prev.updatedAt = new Date().toISOString();
      return { next: prev, atomWrites: [] };
    },
  });

  counter('kg.workspace.memory_chunk.revoked', { workspaceId });
  logger.info('[kg] memory-chunk atoms revoked', { filePath, workspaceId });
}

export function deriveMemoryChunkTags(
  this: KnowledgeGraphService,
  args: {
    scope: string;
    fileName: string;
    repoSlug?: string;
    chunkText: string;
    scopeLevel?: string;
    spaceId?: string | null;
  }
): string[] {
  const out: string[] = [];

  const memScopeTag = this.normalizeTag(args.scope);
  if (memScopeTag) out.push(memScopeTag);

  const stem = args.fileName.replace(/\.md$/, '');
  const fileTag = this.normalizeTag(stem);
  if (fileTag) out.push(fileTag);

  if (args.repoSlug) {
    const repoName = args.repoSlug.split('/').pop() ?? '';
    const repoTag = this.normalizeTag(repoName);
    if (repoTag) out.push(repoTag);
  }

  for (const t of this.extractTitleTags(args.chunkText.slice(0, 200))) {
    out.push(t);
  }

  const deduped = Array.from(new Set(out.filter(Boolean)));
  const contentTags = deduped.slice(0, KG_LIMITS.MAX_TAGS_PER_ATOM);

  return [...contentTags, ...deriveScopeTags(args)];
}

// ─────────────── run-outcome atom operations (v2, space manifest) ───────────────

export async function upsertRunOutcomeAtom(
  this: KnowledgeGraphService,
  args: {
    agentRunId: string;
    workspaceId: string;
    spaceId: string;
    summary: string;
    whatChanged: string[];
    agentRole?: string | null;
    taskLabels?: string[];
    /**
     * The chat SESSION that produced this run outcome. Absent for an
     * autonomous run, which has no session.
     */
    sessionId?: string;
    /**
     * Whether the run succeeded. Defaults true (back-compat). On failure the
     * atom is STILL written - the failure mode is the learning - but tagged
     * `failed` and body-marked.
     */
    success?: boolean;
  }
): Promise<void> {
  const {
    agentRunId,
    workspaceId,
    spaceId,
    summary,
    whatChanged,
    agentRole,
    taskLabels,
    sessionId,
    success = true,
  } = args;
  const atomId = `ka_run_${agentRunId}`;
  const changedStr =
    whatChanged.length > 0 ? ` | Changed: ${whatChanged.join(', ')}` : '';
  // Mark failures inline so the injected `<prior_knowledge>` block reads as
  // a cautionary lesson ("this was already tried, it failed"), not a how-to.
  const outcomePrefix = success ? '' : 'FAILED ATTEMPT — ';
  const rawBody = `${outcomePrefix}${summary}${changedStr}`;

  if (rawBody.length < KG_LIMITS.MIN_BODY_CHARS) {
    logger.info('[kg] run-outcome body below quality floor, skipping', {
      agentRunId,
      bodyLen: rawBody.length,
    });
    return;
  }

  counter('kg.project.run_outcome.upsert_attempts', {
    workspaceId,
    spaceId,
  });

  const derivedTags = this.deriveRunOutcomeTags({
    taskLabels: taskLabels ?? [],
    whatChanged,
    agentRole,
    summary,
    success,
  });
  const now = new Date().toISOString();
  const storeKey = KG_STORE_PATHS.atom(workspaceId, spaceId, atomId);
  const truncatedBody = truncateAtomBody(rawBody);
  // Embed the prose body best-effort before the mutator.
  const embedded = await this.embedAtomBody(truncatedBody, workspaceId);

  await this.mutateManifest({
    workspaceId,
    spaceId,
    writerType: 'run-outcome-upsert',
    mutator: (prev) => {
      const manifest: KnowledgeManifest = prev ?? {
        schemaVersion: KG_SCHEMA_VERSION,
        spaceId,
        updatedAt: now,
        atoms: [],
      };

      const existingIdx = manifest.atoms.findIndex(
        (a) =>
          isRunOutcomeAtom(a) &&
          (a as RunOutcomeManifestEntry).agentRunId === agentRunId
      );

      const newEntry: RunOutcomeManifestEntry = {
        schemaVersion: KG_SCHEMA_VERSION,
        id: atomId,
        workspaceId,
        spaceId,
        type: 'run-outcome',
        agentRunId,
        ...(sessionId ? { sessionId } : {}),
        outcome: success ? 'success' : 'failure',
        tags: derivedTags,
        body: truncatedBody,
        // I1/I4: seed a fresh run-outcome UNPROVEN by signal richness - a
        // failed attempt with no diff lands at the floor (a cautionary lesson,
        // not a ranked solution), a successful multi-file run near the
        // max. Upserts preserve the earned confidence.
        confidence:
          existingIdx >= 0
            ? manifest.atoms[existingIdx].confidence
            : classBSeedConfidence([
                success,
                whatChanged.length > 0,
                whatChanged.length >= 3,
              ]),
        reverted: false,
        edges: [],
        created: existingIdx >= 0 ? manifest.atoms[existingIdx].created : now,
        lastAccessedAt: now,
        lastReinforcedAt: now,
        // Fresh vector wins; preserve prior on failure.
        embedding:
          embedded.embedding ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].embedding
            : undefined),
        embeddingModel:
          embedded.embeddingModel ??
          (existingIdx >= 0
            ? manifest.atoms[existingIdx].embeddingModel
            : undefined),
        storeKey,
      };

      const peers = manifest.atoms.filter(
        (a) => a.id !== atomId && !a.reverted
      );
      // A run outcome's edges are exactly what `computeEdges` infers from tag
      // and semantic overlap with its peers.
      const inferredEdges = this.computeEdges(newEntry, peers);

      newEntry.edges = capEdges(dedupeByTriple(inferredEdges));

      if (existingIdx >= 0) {
        manifest.atoms[existingIdx] = newEntry;
      } else {
        manifest.atoms.push(newEntry);
      }

      const peersWithBackRefs = applyEdgesBidirectionally(
        newEntry,
        manifest.atoms.filter((a) => a.id !== atomId)
      );
      for (const updated of peersWithBackRefs) {
        const peerIdx = manifest.atoms.findIndex((a) => a.id === updated.id);
        if (peerIdx >= 0) manifest.atoms[peerIdx] = updated;
      }

      manifest.updatedAt = now;

      const sessionLine = sessionId ? `\nsessionId: ${sessionId}` : '';
      const atomMd = `---\nid: ${atomId}\ntype: run-outcome\nagentRunId: ${agentRunId}${sessionLine}\noutcome: ${success ? 'success' : 'failure'}\ntags: ${derivedTags.join(', ')}\nconfidence: ${newEntry.confidence}\n---\n${truncatedBody}`;

      return { next: manifest, atomWrites: [{ key: storeKey, body: atomMd }] };
    },
  });

  // The atom is committed; the vector may not be. An empty `embedded` on a non-empty
  // body means the embed failed. Hand it to the outbox: the worker is already running
  // (poll, backoff, attempt cap) and the retry re-checks `atomNeedsEmbedding` under
  // the CAS load, so it is idempotent and a concurrent write that already supplied a
  // vector makes it a no-op.
  if (truncatedBody.trim().length > 0 && !embedded.embedding) {
    await this.enqueueEmbedRetry({
      workspaceId,
      atomId,
      spaceId: spaceId,
    });
  }

  counter('kg.project.run_outcome.upserted', { workspaceId, spaceId });
  logger.info('[kg] run-outcome atom upserted', {
    agentRunId,
    sessionId,
    workspaceId,
    spaceId,
    atomId,
  });
}

export function deriveRunOutcomeTags(
  this: KnowledgeGraphService,
  args: {
    taskLabels: string[];
    whatChanged: string[];
    agentRole?: string | null;
    summary?: string;
    success?: boolean;
  }
): string[] {
  const out: string[] = [];

  // Failure marker first so it survives the MAX_TAGS_PER_ATOM cap - lets
  // retrieval + a future "failed attempts" view filter run-outcome atoms.
  if (args.success === false) {
    const failTag = this.normalizeTag('failed');
    if (failTag) out.push(failTag);
  }

  for (const label of args.taskLabels) {
    const tag = this.normalizeTag(label);
    if (tag) out.push(tag);
  }

  out.push(...this.extractFileTags(args.whatChanged));

  if (args.summary) {
    for (const t of this.extractTitleTags(args.summary.slice(0, 200))) {
      out.push(t);
    }
  }

  if (args.agentRole) {
    const roleTag = this.normalizeTag(args.agentRole);
    if (roleTag) out.push(roleTag);
  }

  const deduped = Array.from(new Set(out.filter(Boolean)));
  return deduped.slice(0, KG_LIMITS.MAX_TAGS_PER_ATOM);
}
