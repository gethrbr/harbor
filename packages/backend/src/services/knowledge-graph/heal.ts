// Repairs drift between the manifests and the database: atoms, scope tags and the live set.

import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
  STORED_MIRROR_HEAL_WRITER,
} from '@/lib/kg/stored-values';
import {
  KG_SCHEMA_VERSION,
  isLegacySkillAtom,
  type ConventionManifestEntry,
  type RunOutcomeManifestEntry,
  type FactManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
  isRunOutcomeAtom,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter, gauge } from '@/lib/utils/metrics.util';
import { timeSpan } from '@/lib/utils/perf-timing';

import { deriveScopeTags, replaceScopeTags } from '../scope-tags';
import type { ScopeTagHealSummary, MirrorMembershipHealSummary } from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

const REVIVE_FAILED_LOG = '[kg] mirror heal: revive failed';
const DRIFT_HEALED_LOG = '[kg] manifest live-set drift healed';

/**
 * Reconcile the workspace manifest against Postgres-of-record for conventions and
 * `Fact` rows, and drop leftover skill atoms. Heals drift from gaps and from
 * transient failures (the upsert hook is non-blocking and only logs on error).
 *
 * Diff strategy:
 *   - DB ACTIVE not in manifest: upsert (heals missing)
 *   - In manifest but not DB ACTIVE: revoke (heals stale archives and deletions)
 *   - In both: leave alone (body edits go through `update()`, which fires its own
 *     hook)
 * Runs on every graph endpoint read, with at most one object-store write per drifted row.
 */
export async function reconcileWorkspaceAtoms(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<{
  conventionsUpserted: number;
  conventionsRevoked: number;
  skillsRevoked: number;
  memoriesUpserted: number;
  memoriesRevoked: number;
}> {
  const [conventions, memories, wsManifest] = await Promise.all([
    this.prisma.convention.findMany({
      where: { workspaceId, status: 'ACTIVE' },
    }),
    this.prisma.fact.findMany({
      where: { workspaceId, status: 'ACTIVE' },
    }),
    // Distinct span name: this is a duplicate workspace-manifest GET
    // (snapshot-build loads it again).
    timeSpan('s3-get-ws-manifest-reconcile', () =>
      this.loadWorkspaceManifest(workspaceId)
    ),
  ]);

  const activeConventionIds = new Set(conventions.map((c) => c.id));
  const activeMemoryIds = new Set(memories.map((m) => m.id));

  const inManifestConventionIds = new Set<string>();
  const inManifestMemoryIds = new Set<string>();
  let hasLegacySkills = false;

  if (wsManifest) {
    for (const atom of wsManifest.manifest.atoms) {
      if (atom.type === 'convention') {
        inManifestConventionIds.add(
          (atom as ConventionManifestEntry).conventionId
        );
      } else if (isLegacySkillAtom(atom)) {
        hasLegacySkills = true;
      } else if (atom.type === STORED_FACT_ATOM_TYPE) {
        inManifestMemoryIds.add(
          (atom as FactManifestEntry)[STORED_FACT_ID_KEY]
        );
      }
    }
  }

  let conventionsUpserted = 0;
  let conventionsRevoked = 0;
  let skillsRevoked = 0;
  let memoriesUpserted = 0;
  let memoriesRevoked = 0;

  for (const c of conventions) {
    if (inManifestConventionIds.has(c.id)) continue;
    try {
      await this.upsertConventionAtom({
        conventionId: c.id,
        body: c.body,
        category: c.category,
        scopeLevel: c.scopeLevel,
        workspaceId: c.workspaceId,
        spaceId: c.spaceId,
        // Heal the full target set, not the mirror column. A
        // reconcile that passed only `spaceId` would quietly narrow a
        // multi-target rule to its first Space every time it drifted out of the
        // manifest, a silent loss of reach.
        spaceIds: c.spaceIds,
        // A Convention row is never FACT (that kind lives in the
        // Fact table); narrow LearningKind → the convention atom-kind tag.
        kind: c.kind === 'FACT' ? 'CONVENTION' : c.kind,
        // Heal the atom with its current provisional marker
        // so a reconcile (fires on every graph read) never regresses a still-
        // provisional atom to full weight nor re-marks a graduated one.
        autoProvisional: c.autoProvisional,
        // Heal the always-on marker from the row (a drifted-out-of-manifest
        // standing rule must come back as always-on, not a plain convention).
        alwaysInject: c.alwaysInject,
      });
      conventionsUpserted++;
    } catch (err) {
      logger.warn('[kg] reconcile: convention upsert failed', {
        conventionId: c.id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }
  for (const id of inManifestConventionIds) {
    if (activeConventionIds.has(id)) continue;
    try {
      await this.revokeConventionAtom({
        conventionId: id,
        workspaceId,
        // A live-set reconcile, not a decision (this method is unused;
        // labelled anyway, so a revival cannot report its heals as human
        // archiving).
        cause: 'reconcile',
      });
      conventionsRevoked++;
    } catch (err) {
      logger.warn('[kg] reconcile: convention revoke failed', {
        conventionId: id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  if (hasLegacySkills) {
    try {
      skillsRevoked = await this.revokeLegacySkillAtoms(workspaceId);
    } catch (err) {
      logger.warn('[kg] reconcile: legacy skill revoke failed', {
        workspaceId,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  for (const m of memories) {
    if (inManifestMemoryIds.has(m.id)) continue;
    try {
      await this.upsertFactAtom({
        [STORED_FACT_ID_KEY]: m.id,
        name: m.name,
        content: m.content,
        type: m.type,
        category: m.category,
        scopeLevel: m.scopeLevel,
        workspaceId: m.workspaceId,
        spaceId: m.spaceId,
        autoProvisional: m.autoProvisional,
      });
      memoriesUpserted++;
    } catch (err) {
      logger.warn('[kg] reconcile: fact upsert failed', {
        factId: m.id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }
  for (const id of inManifestMemoryIds) {
    if (activeMemoryIds.has(id)) continue;
    try {
      await this.revokeFactAtom({
        [STORED_FACT_ID_KEY]: id,
        workspaceId,
        cause: 'reconcile',
      });
      memoriesRevoked++;
    } catch (err) {
      logger.warn('[kg] reconcile: fact revoke failed', {
        factId: id,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  const totalRepairs =
    conventionsUpserted +
    conventionsRevoked +
    skillsRevoked +
    memoriesUpserted +
    memoriesRevoked;

  if (totalRepairs > 0) {
    logger.info('[kg] workspace reconciled (drift healed)', {
      workspaceId,
      conventionsUpserted,
      conventionsRevoked,
      skillsRevoked,
      memoriesUpserted,
      memoriesRevoked,
    });
    counter('kg.workspace.reconcile.repairs', {
      workspaceId,
      count: totalRepairs,
    });
  }

  return {
    conventionsUpserted,
    conventionsRevoked,
    skillsRevoked,
    memoriesUpserted,
    memoriesRevoked,
  };
}

/**
 * Re-derive every workspace atom's `scope:` tags from its row and heal the ones that
 * disagree: the content invariant `reconcileWorkspaceAtoms` does not check (it diffs
 * the live set only). Writes happen only on drift, and one manifest mutation heals the
 * whole workspace. It must never:
 *   - re-embed or touch `reverted` / `confidence` / `created` / `lastReinforcedAt`,
 *     nor use `upsertConventionAtom`, which hard-codes `reverted: false`.
 *   - mutate an entry in place: `persistAtomsToDb` compares against a shallow
 *     snapshot, so nothing would persist.
 *   - move a `scope:user:` tag between people; those are skipped and warned.
 */
export async function healScopeTagDrift(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** Compute and report the repair without writing it - the gate predicts
     *  from this, then measures the real thing. */
    dryRun?: boolean;
  }
): Promise<ScopeTagHealSummary> {
  const { workspaceId, dryRun = false } = args;
  const summary: ScopeTagHealSummary = {
    scanned: 0,
    healed: 0,
    skippedUserMove: 0,
    unmatched: 0,
    byDirection: {},
    healedAtomIds: [],
  };

  const [conventions, memories] = await Promise.all([
    this.prisma.convention.findMany({
      where: { workspaceId, status: 'ACTIVE' },
    }),
    this.prisma.fact.findMany({
      where: { workspaceId, status: 'ACTIVE' },
    }),
  ]);
  const convById = new Map(conventions.map((c) => [c.id, c]));
  const memoryById = new Map(memories.map((m) => [m.id, m]));

  /** The row's reach, or null when there is no ACTIVE row to ask (an orphan
   *  atom, or a row that has since been archived, whose atom the revoke arm
   *  owns). */
  const expectedFor = (atom: WorkspaceManifestEntry): string[] | null => {
    if (atom.type === 'convention') {
      const row = convById.get((atom as ConventionManifestEntry).conventionId);
      if (!row) return null;
      return deriveScopeTags({
        scopeLevel: row.scopeLevel,
        spaceId: row.spaceId,
        spaceIds: row.spaceIds,
        // Mirrors the reconcile's own narrowing: a Convention row is never
        // FACT (that kind lives in its own table).
        kind: row.kind === 'FACT' ? 'CONVENTION' : row.kind,
      });
    }
    if (atom.type === STORED_FACT_ATOM_TYPE) {
      const row = memoryById.get(
        (atom as FactManifestEntry)[STORED_FACT_ID_KEY]
      );
      if (!row) return null;
      return deriveScopeTags({
        scopeLevel: row.scopeLevel,
        spaceId: row.spaceId,
      });
    }
    // memory-chunk and the space-atom kinds carry no space column, so
    // there is nothing for their tags to disagree WITH.
    return null;
  };

  const classify = (before: string[], after: string[]): string => {
    const cls = (tags: string[]): string =>
      tags.some((t) => t.startsWith('scope:user:'))
        ? 'user'
        : tags.some((t) => t.startsWith('scope:project:'))
          ? 'space'
          : tags.includes('scope:workspace')
            ? 'workspace'
            : tags.length === 0
              ? 'none'
              : 'other';
    return `${cls(before)}→${cls(after)}`;
  };

  const nowIso = new Date().toISOString();
  const plan = (
    atoms: readonly WorkspaceManifestEntry[]
  ): WorkspaceManifestEntry[] | null => {
    let changed = false;
    const next = atoms.map((atom) => {
      const expected = expectedFor(atom);
      if (!expected) {
        summary.unmatched += 1;
        return atom;
      }
      summary.scanned += 1;
      const currentScope = atom.tags.filter((t) => t.startsWith('scope:'));
      const heal = replaceScopeTags(atom.tags, expected);
      if (!heal.changed) return atom;

      // The one refusal: never hand a personal atom to a different person.
      if (
        currentScope.some((t) => t.startsWith('scope:user:')) &&
        expected.some((t) => t.startsWith('scope:user:'))
      ) {
        summary.skippedUserMove += 1;
        logger.warn('[kg] scope-heal: refusing to move a personal atom', {
          workspaceId,
          atomId: atom.id,
        });
        return atom;
      }

      const direction = classify(currentScope, expected);
      summary.byDirection[direction] =
        (summary.byDirection[direction] ?? 0) + 1;
      summary.healed += 1;
      summary.healedAtomIds.push(atom.id);
      changed = true;
      // A new object: see the in-place warning above.
      return { ...atom, tags: heal.tags };
    });
    return changed ? next : null;
  };

  // A dry run goes through the same mutation, returning `noChange` at the end instead
  // of reading the manifest itself. Under PG-truth the write path loads `kg_atoms`
  // and the object store is an async DR projection, so the stores can disagree; a prediction
  // computed by a different loader than the write is not a prediction.
  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'scope-tag-heal',
    mutator: (prev) => {
      // Re-planned inside the mutation so the decision is taken against the
      // atoms the write will actually replace, under the same lock, and reset
      // first, because the CAS path can call this mutator more than once.
      summary.scanned = 0;
      summary.healed = 0;
      summary.skippedUserMove = 0;
      summary.unmatched = 0;
      summary.byDirection = {};
      summary.healedAtomIds = [];

      const base: WorkspaceKnowledgeManifest = prev ?? {
        schemaVersion: KG_SCHEMA_VERSION,
        workspaceId,
        updatedAt: nowIso,
        atoms: [],
      };
      const next = plan(base.atoms);
      if (!next || dryRun)
        return { next: base, atomWrites: [], noChange: true };
      return {
        next: { ...base, updatedAt: nowIso, atoms: next },
        atomWrites: [],
      };
    },
  });

  if (summary.healed > 0) {
    logger.info('[kg] scope-tag drift healed', {
      workspaceId,
      healed: summary.healed,
      byDirection: summary.byDirection,
    });
    counter('kg.scope_heal.atoms', { workspaceId, count: summary.healed });
  }
  return summary;
}

/**
 * The live-set invariant: every live workspace atom has a row, and every ACTIVE row
 * has a live atom. Sibling of {@link healScopeTagDrift}, which holds the content
 * invariant. An ACTIVE rule with no atom is withheld from every surface, and a live
 * atom with no row is served but cannot be edited or retired. It must never:
 *   - revive an atom something reverted on purpose (`reverted` plus a `capArchivedAt`
 *     marker is the atom-cap fence). Only absent atoms are revived.
 *   - merge causes: no-row and ARCHIVED-row atoms are both revoked, but
 *     `revokedByCause` keeps them apart.
 *   - mutate in place or sum the directions ({@link MirrorMembershipHealSummary}).
 */
export async function healManifestMembershipDrift(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** Compute and report the repair without writing it. Goes through the SAME
     *  mutation and returns `noChange`, never a second loader (a prediction
     *  computed by a different loader is not a prediction). */
    dryRun?: boolean;
  }
): Promise<MirrorMembershipHealSummary> {
  const { workspaceId, dryRun = false } = args;
  const summary: MirrorMembershipHealSummary = {
    scannedAtoms: 0,
    scannedRows: 0,
    revoked: 0,
    revokedByCause: { noRow: 0, archivedRow: 0, retiredType: 0 },
    revived: 0,
    skippedReverted: { capArchived: 0, other: 0 },
    reviveFailures: 0,
    byType: {},
    revokedAtomIds: [],
    revivedAtomIds: [],
  };
  const bump = (type: string, dir: 'revoked' | 'revived'): void => {
    summary.byType[type] ??= { revoked: 0, revived: 0 };
    summary.byType[type][dir] += 1;
  };

  const [
    conventionIds,
    memoryIds,
    activeConventions,
    activeMemories,
    atomRows,
  ] = await Promise.all([
    // Every status, id-only - not to decide the revoke (that is ACTIVE-only,
    // below) but to name its CAUSE: a row that exists and is archived accuses
    // the archive path; a row that does not exist accuses whatever deleted it
    // without calling a writer.
    this.prisma.convention.findMany({
      where: { workspaceId },
      select: { id: true },
    }),
    this.prisma.fact.findMany({
      where: { workspaceId },
      select: { id: true },
    }),
    this.prisma.convention.findMany({
      where: { workspaceId, status: 'ACTIVE' },
    }),
    this.prisma.fact.findMany({
      where: { workspaceId, status: 'ACTIVE' },
    }),
    // The reverted mirror rows - the only place "taken out on purpose" is
    // legible under PG-truth, where the manifest loader filters them away.
    this.prisma.kgAtom.findMany({
      where: { workspaceId, spaceId: null, reverted: true },
      select: { id: true, capArchivedAt: true },
    }),
  ]);

  const rowExists = new Set<string>([
    ...conventionIds.map((r) => r.id),
    ...memoryIds.map((r) => r.id),
  ]);
  // The invariant is `live atom <=> ACTIVE row`, and the revoke arm holds the forward
  // half. An archived row is decidable evidence outside the corpus, so its atom must
  // not be live. Revoking on "no row at all" alone would leave unowned a rule the user
  // archived that keeps being injected. It costs nothing to close: it only fires when
  // the archive path has failed.
  const activeRowIds = new Set<string>([
    ...activeConventions.map((r) => r.id),
    ...activeMemories.map((r) => r.id),
  ]);
  summary.scannedRows = activeConventions.length + activeMemories.length;

  // Reverted ids come from both stores on purpose: under PG-truth the manifest
  // loader drops reverted atoms (so only `kg_atoms` knows), under the object store
  // kill-switch the cap sweep marks them in place and leaves them in the array
  // (so only the manifest knows). The union is the conservative read.
  const revertedIds = new Set(atomRows.map((r) => r.id));
  const capArchivedIds = new Set(
    atomRows.filter((r) => r.capArchivedAt).map((r) => r.id)
  );

  /** The row id a mirrored atom claims, or null for a type with no row. */
  const rowIdOf = (atom: WorkspaceManifestEntry): string | null => {
    if (atom.type === 'convention')
      return (atom as ConventionManifestEntry).conventionId;
    if (atom.type === STORED_FACT_ATOM_TYPE)
      return (atom as FactManifestEntry)[STORED_FACT_ID_KEY];
    return null;
  };

  const nowIso = new Date().toISOString();
  const liveAtomIds = new Set<string>();

  // ── Arm 1: revoke the orphans. One mutation for the whole workspace: the
  // manifest is a single document, so N splices cost one lock and one write.
  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: STORED_MIRROR_HEAL_WRITER,
    mutator: (prev) => {
      // Re-planned under the lock against the atoms the write will replace,
      // and reset first because the CAS path can call this more than once.
      summary.scannedAtoms = 0;
      summary.revoked = 0;
      summary.revokedByCause = { noRow: 0, archivedRow: 0, retiredType: 0 };
      summary.revokedAtomIds = [];
      for (const t of Object.keys(summary.byType))
        summary.byType[t].revoked = 0;
      liveAtomIds.clear();

      const base: WorkspaceKnowledgeManifest = prev ?? {
        schemaVersion: KG_SCHEMA_VERSION,
        workspaceId,
        updatedAt: nowIso,
        atoms: [],
      };

      const dropped = new Set<string>();
      const keep: WorkspaceManifestEntry[] = [];
      for (const atom of base.atoms) {
        const rowId = rowIdOf(atom);
        if (rowId === null) {
          keep.push(atom);
          continue;
        }
        if (atom.reverted) {
          // store-truth carries these in the array; they are not live, so neither
          // arm may touch them, and they are "taken out on purpose" for the
          // revive arm below.
          revertedIds.add(atom.id);
          keep.push(atom);
          continue;
        }
        summary.scannedAtoms += 1;
        // A leftover skill atom goes whatever its row says, so it is judged
        // before the ACTIVE-row test.
        if (isLegacySkillAtom(atom)) {
          dropped.add(atom.id);
          summary.revoked += 1;
          summary.revokedByCause.retiredType += 1;
          summary.revokedAtomIds.push(atom.id);
          bump(String((atom as { type?: string }).type), 'revoked');
          continue;
        }
        if (activeRowIds.has(rowId)) {
          liveAtomIds.add(atom.id);
          keep.push(atom);
          continue;
        }
        dropped.add(atom.id);
        summary.revoked += 1;
        summary.revokedByCause[
          rowExists.has(rowId) ? 'archivedRow' : 'noRow'
        ] += 1;
        summary.revokedAtomIds.push(atom.id);
        bump(atom.type, 'revoked');
      }

      if (dropped.size === 0 || dryRun)
        return { next: base, atomWrites: [], noChange: true };

      // Edges pointing at a dropped atom go with it - a NEW peer object, not
      // an in-place filter, or `persistAtomsToDb` compares the object to
      // itself and the back-ref survives the atom.
      const cleaned = keep.map((atom) =>
        atom.edges?.some((e) => dropped.has(e.targetId))
          ? {
              ...atom,
              edges: atom.edges.filter((e) => !dropped.has(e.targetId)),
            }
          : atom
      );

      return {
        next: { ...base, updatedAt: nowIso, atoms: cleaned },
        atomWrites: [],
      };
    },
  });

  // ── Arm 2: revive the rows with no atom, through the NORMAL writers. They
  // already heal reach, the provisional marker and the always-on marker
  // correctly; re-deriving an atom here would make this the seventh writer of
  // a rule the wave has spent three slices collapsing into one.
  const reviveCandidates: Array<{
    atomId: string;
    run: () => Promise<void>;
  }> = [];

  for (const c of activeConventions) {
    const atomId = `ka_conv_${c.id}`;
    if (liveAtomIds.has(atomId)) continue;
    if (revertedIds.has(atomId)) {
      summary.skippedReverted[
        capArchivedIds.has(atomId) ? 'capArchived' : 'other'
      ] += 1;
      continue;
    }
    reviveCandidates.push({
      atomId,
      run: () =>
        this.upsertConventionAtom({
          conventionId: c.id,
          body: c.body,
          category: c.category,
          scopeLevel: c.scopeLevel,
          workspaceId: c.workspaceId,
          spaceId: c.spaceId,
          spaceIds: c.spaceIds,
          kind: c.kind === 'FACT' ? 'CONVENTION' : c.kind,
          autoProvisional: c.autoProvisional,
          alwaysInject: c.alwaysInject,
          // Carried, unlike `reconcileWorkspaceAtoms`: a rule revived without its expiry is a
          // rule the daily expiry sweep cannot retire, so the repair would make an atom
          // more immortal than the row says.
          expiresAt: c.expiresAt ? c.expiresAt.toISOString() : null,
        }),
    });
  }
  for (const m of activeMemories) {
    const atomId = `ka_tmem_${m.id}`;
    if (liveAtomIds.has(atomId)) continue;
    if (revertedIds.has(atomId)) {
      summary.skippedReverted[
        capArchivedIds.has(atomId) ? 'capArchived' : 'other'
      ] += 1;
      continue;
    }
    reviveCandidates.push({
      atomId,
      run: () =>
        this.upsertFactAtom({
          [STORED_FACT_ID_KEY]: m.id,
          name: m.name,
          content: m.content,
          type: m.type,
          category: m.category,
          scopeLevel: m.scopeLevel,
          workspaceId: m.workspaceId,
          spaceId: m.spaceId,
          autoProvisional: m.autoProvisional,
        }),
    });
  }

  for (const candidate of reviveCandidates) {
    const type = candidate.atomId.startsWith('ka_conv_')
      ? 'convention'
      : STORED_FACT_ATOM_TYPE;
    if (dryRun) {
      summary.revived += 1;
      summary.revivedAtomIds.push(candidate.atomId);
      bump(type, 'revived');
      continue;
    }
    try {
      await candidate.run();
      summary.revived += 1;
      summary.revivedAtomIds.push(candidate.atomId);
      bump(type, 'revived');
    } catch (error) {
      // Counted apart from `revived`: a failed repair reported as a repair is
      // the shape the todo is about, one layer in.
      summary.reviveFailures += 1;
      logger.warn(REVIVE_FAILED_LOG, {
        workspaceId,
        atomId: candidate.atomId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  if (summary.revoked > 0 || summary.revived > 0) {
    logger.info(DRIFT_HEALED_LOG, {
      workspaceId,
      revoked: summary.revoked,
      revived: summary.revived,
      byType: summary.byType,
      dryRun,
    });
  }
  // Two gauges, never one - this is the per-direction instrument the netting
  // count delta in `emitEntityAtomDriftGauges` cannot be. Emitted on every
  // pass INCLUDING zero, because a silent instrument and a clean workspace
  // have to be distinguishable, and emitted from the pass that found them so
  // the number is computed by the thing that acts on it.
  gauge('kg.mirror.orphan_atoms_found', summary.revoked, { workspaceId });
  gauge(
    'kg.mirror.missing_atoms_found',
    summary.revived + summary.reviveFailures,
    {
      workspaceId,
    }
  );
  return summary;
}

/**
 * Space-manifest sibling of `reconcileWorkspaceAtoms`. Revoke-only: removes atoms
 * whose backing DB row does not qualify. It does not re-create missing atoms: the
 * upsert pipelines for task and run-outcome are heavy (relation joins, comment
 * scoring, summary derivation) and inappropriate on a read path. New atoms land via
 * the write-side hooks.
 *
 * Covered: run-outcome atoms whose AgentRun is gone. Not covered: doc atoms
 * (1:N chunking would need the chunker) and user-activity atoms (derived from
 * assignment events).
 */
export async function reconcileSpaceAtoms(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string
): Promise<{ runOutcomesRevoked: number }> {
  const loaded = await timeSpan('s3-get-proj-manifest-reconcile', () =>
    this.loadManifest(workspaceId, spaceId)
  );
  if (!loaded) return { runOutcomesRevoked: 0 };

  const runAgentRunIds = new Set<string>();

  for (const atom of loaded.manifest.atoms) {
    if (isRunOutcomeAtom(atom)) {
      runAgentRunIds.add((atom as RunOutcomeManifestEntry).agentRunId);
    }
  }

  if (runAgentRunIds.size === 0) {
    return { runOutcomesRevoked: 0 };
  }

  const existingRuns = await this.prisma.agentRun.findMany({
    where: { id: { in: [...runAgentRunIds] } },
    select: { id: true },
  });

  const existingRunIds = new Set(existingRuns.map((r) => r.id));

  let runOutcomesRevoked = 0;

  for (const agentRunId of runAgentRunIds) {
    if (existingRunIds.has(agentRunId)) continue;
    try {
      await this.revokeRunOutcomeAtom({
        agentRunId,
        spaceId,
        workspaceId,
      });
      runOutcomesRevoked++;
    } catch (err) {
      logger.warn('[kg] reconcile: run-outcome revoke failed', {
        agentRunId,
        spaceId,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  if (runOutcomesRevoked > 0) {
    logger.info('[kg] space reconciled (drift healed)', {
      workspaceId,
      spaceId,
      runOutcomesRevoked,
    });
    counter('kg.project.reconcile.repairs', {
      workspaceId,
      spaceId,
      count: runOutcomesRevoked,
    });
  }

  return { runOutcomesRevoked };
}
