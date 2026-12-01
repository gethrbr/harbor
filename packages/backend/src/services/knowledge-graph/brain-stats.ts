// The brain's numbers and map: stats, fleet reach, repo previews and clusters.

import { type RecallPrincipal } from '@/lib/kg/atom-acl';
import { analyzeBrain } from '@/lib/kg/brain-map';
import {
  type ManifestEntry,
  type WorkspaceManifestEntry,
  isSeedAtom,
} from '@/lib/types/knowledge-graph';

import { evaluateScopeTags } from '../scope-tags';
import { ALWAYS_ON_MAX_RULES, ALWAYS_ON_MAX_CHARS } from './config';
import {
  injectedAtomKind,
  injectedAtomTitle,
  buildUncitedAtoms,
  buildInjectedAtomMeta,
} from './results';
import { round2 } from './text';
import {
  BRAIN_STATS_WEEK_MS,
  BRAIN_STATS_TOP_RULES_LIMIT,
  BRAIN_STATS_SHARE_MS,
  BRAIN_MAP_HUB_LIMIT,
  BRAIN_MAP_CLUSTER_LIMIT,
  BRAIN_MAP_SURPRISE_LIMIT,
  BRAIN_MAP_MEMBERS_PER_CLUSTER,
  BRAIN_MAP_REINFORCE_EPSILON_MS,
} from './types';
import type {
  RepoContextPreview,
  BrainTopRule,
  WorkspaceBrainStats,
  BrainStatsAtom,
  BrainStatsRead,
  BrainMapHub,
  BrainMapClusterMember,
  BrainMapCluster,
  BrainMapSurprise,
  WorkspaceBrainMap,
} from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * Org-brain dashboard stats. Aggregates the workspace's KG manifests into the
 * numbers the dashboard renders: brain size (total real atoms), growth (atoms
 * created in the trailing window), and the top conventions and patterns by
 * confidence ("top rules").
 *
 * Counts only real knowledge: `reverted` (pruned) and `isSeed` (demo/test) atoms are
 * excluded from every figure, mirroring the retrieval guards. Reads the same
 * manifest primitives as `getWorkspaceManifestSnapshot` but skips the cross-manifest
 * edge computation. Returns `null` when the workspace has no manifests at all, so
 * the renderer can show an onboarding empty state rather than "0 known".
 */
export async function getWorkspaceBrainStats(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** Trailing window for "added this week". Defaults to 7 days. */
    windowMs?: number;
    /** How many top rules to return. Defaults to 5. */
    topRulesLimit?: number;
    /**
     * The Spaces the caller reaches, from
     * `visibleSpaceIds`. Every read that serves a person passes it; see
     * {@link keepReachable}.
     */
    readableSpaceIds?: readonly string[];
  }
): Promise<WorkspaceBrainStats | null> {
  const { workspaceId, readableSpaceIds } = args;
  const windowMs = args.windowMs ?? BRAIN_STATS_WEEK_MS;
  const topRulesLimit = args.topRulesLimit ?? BRAIN_STATS_TOP_RULES_LIMIT;

  const atoms = await this.readBrainStatsAtoms(workspaceId);
  if (atoms === null) return null;

  // A Space manifest's Space is its key; a workspace atom's is in
  // its tags, read the way `keepReachable` reads them.
  const chain = readableSpaceIds ? { spaceIds: readableSpaceIds } : null;
  const reaches = (atom: BrainStatsAtom): boolean =>
    chain === null ||
    ((atom.manifestSpaceId === null ||
      chain.spaceIds.includes(atom.manifestSpaceId)) &&
      evaluateScopeTags(atom.tags, chain).allowed);

  const cutoffMs = Date.now() - windowMs;
  let totalAtoms = 0;
  let addedThisWeek = 0;
  const rules: NonNullable<BrainStatsAtom['rule']>[] = [];

  for (const atom of atoms) {
    if (!reaches(atom)) continue;
    totalAtoms += 1;
    const createdMs = Date.parse(atom.created);
    if (Number.isFinite(createdMs) && createdMs >= cutoffMs) {
      addedThisWeek += 1;
    }
    if (atom.rule) rules.push(atom.rule);
  }

  const topRules: BrainTopRule[] = rules
    .sort(
      (a, b) =>
        b.confidence - a.confidence ||
        b.lastAccessedAt.localeCompare(a.lastAccessedAt)
    )
    .slice(0, topRulesLimit)
    .map((rule) => ({
      title: rule.title,
      kind: rule.kind,
      confidence: round2(rule.confidence),
    }));

  return { totalAtoms, addedThisWeek, topRules };
}

/**
 * The workspace's real atoms for brain stats, read once and shared.
 * Calls that arrive while a read runs wait on it, and calls in the
 * `BRAIN_STATS_SHARE_MS` after it reuse it, so a loop of requests costs one
 * read a minute. A failed read is dropped, so the next call tries again.
 * `null` is a cold workspace, with no manifest at all.
 */
export function readBrainStatsAtoms(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<BrainStatsAtom[] | null> {
  const now = Date.now();
  // An in-flight read is shared for one window too, not for ever: the object store
  // client sets no request timeout, and a stuck read would otherwise hold
  // every later caller for this workspace until the process restarts.
  const fresh = (read: BrainStatsRead): boolean =>
    now - (read.settledAt ?? read.startedAt) < BRAIN_STATS_SHARE_MS;

  const shared = this.brainStatsReads.get(workspaceId);
  if (shared && fresh(shared)) return shared.atoms;

  // Expired reads go when a new one starts, so the map holds only the
  // workspaces read in the last window.
  for (const [key, read] of this.brainStatsReads) {
    if (!fresh(read)) this.brainStatsReads.delete(key);
  }
  const read: BrainStatsRead = {
    atoms: this.loadBrainStatsAtoms(workspaceId),
    startedAt: now,
    settledAt: null,
  };
  this.brainStatsReads.set(workspaceId, read);
  read.atoms.then(
    () => {
      read.settledAt = Date.now();
    },
    () => {
      if (this.brainStatsReads.get(workspaceId) === read) {
        this.brainStatsReads.delete(workspaceId);
      }
    }
  );
  return read.atoms;
}

/** The read itself, for {@link readBrainStatsAtoms}: every manifest, once. */
export async function loadBrainStatsAtoms(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<BrainStatsAtom[] | null> {
  const [spaceIds, wsLoaded] = await Promise.all([
    this.listSpaceIdsWithManifest(workspaceId),
    this.loadWorkspaceManifest(workspaceId),
  ]);

  if (spaceIds.length === 0 && !wsLoaded) {
    return null;
  }

  const atoms: BrainStatsAtom[] = [];
  const keep = (atom: ManifestEntry, manifestSpaceId: string | null): void => {
    // These are shared atoms (there is no personal tier), so they are counted: excluding
    // them would undercount the shared brain.
    if (atom.reverted || isSeedAtom(atom)) return;
    atoms.push({
      manifestSpaceId,
      tags: atom.tags,
      created: atom.created,
      rule:
        atom.type === 'convention'
          ? {
              title: injectedAtomTitle(atom),
              kind: injectedAtomKind(atom),
              confidence: atom.confidence,
              lastAccessedAt: atom.lastAccessedAt,
            }
          : null,
    });
  };

  if (wsLoaded) {
    for (const atom of wsLoaded.manifest.atoms) keep(atom, null);
  }
  for (const spaceId of spaceIds) {
    const loaded = await this.loadManifest(workspaceId, spaceId);
    if (!loaded) continue;
    for (const atom of loaded.manifest.atoms) keep(atom, spaceId);
  }
  return atoms;
}

/**
 * How many atoms reach each repo in the fleet.
 *
 * `serves` is a query, not a measurement: it runs through
 * `filterWorkspaceAtomsByScope`, the function a real recall uses. One load, N
 * filters: the workspace manifest is read once and filtered per distinct space
 * tie. Space manifests are not counted, since space-scoped conventions live in
 * the workspace manifest. The number is a candidate pool, not what any agent
 * receives (bounded by `INJECTION_CHAR_BUDGET`, `INJECTION_ATOM_LIMIT` and
 * `ALWAYS_ON_MAX_RULES`), so do not render it against a ceiling. It is ACL-scoped,
 * and `redactedAtoms` is returned so the renderer can say a number is partial.
 */
export async function computeFleetReach(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** Required, for the same reason the loaders require it. */
    principal: RecallPrincipal;
    /** Every repo's space tie; `null` for an unbound repo. Duplicates fine. */
    spaceIds: readonly (string | null)[];
  }
): Promise<{
  /** Atoms in scope, keyed by space tie. `null` = the workspace-only rung. */
  servesBySpaceId: Map<string | null, number>;
  /** The pool before scoping - the denominator behind every count above. */
  workspaceAtoms: number;
  /** Atoms this principal may not see. Partial counts must say so. */
  redactedAtoms: number;
}> {
  const { workspaceId, principal } = args;

  // No `.catch(() => null)` here, unlike the recall path: a prompt must never
  // block on a manifest read, but a table that renders 0 because the object store was down
  // turns a failure into an answer: "no atoms reach this repo" is a claim, and we
  // would be making it from a failure. A cold workspace legitimately loads `null`.
  const loaded = await this.loadWorkspaceManifestForRecall(
    workspaceId,
    principal
  );

  // Same corpus hygiene as `buildContextForRun`: a demo atom a run would never see
  // must not inflate a budget meter either.
  const atoms = (loaded?.manifest.atoms ?? []).filter((a) => !isSeedAtom(a));

  // The workspace-only rung is always computed, whether or not an unbound repo
  // exists: it is the number that makes an "unbound" repo a state rather than
  // a gap, and it is the baseline every bound repo is read against.
  const distinctTies = new Set<string | null>([
    null,
    ...args.spaceIds.map((id) => id ?? null),
  ]);

  const servesBySpaceId = new Map<string | null, number>();
  for (const spaceId of distinctTies) {
    servesBySpaceId.set(
      spaceId,
      this.filterWorkspaceAtomsByScope(atoms, {
        workspaceId,
        spaceId: spaceId ?? undefined,
      }).length
    );
  }

  return {
    servesBySpaceId,
    workspaceAtoms: atoms.length,
    redactedAtoms: loaded?.redactedCount ?? 0,
  };
}

/**
 * The atoms a repo signal may speak about, as opposed to how many of them there are.
 *
 * `computeFleetReach` answers how many and this answers which, off the same loader
 * and the same `filterWorkspaceAtomsByScope`. A check run beside `serves` must
 * select the atoms the thing that computes `serves` selects: a check over a set the
 * repo is not served would retire rules for the wrong repo, and one that missed
 * rules it is served would report coverage it never had.
 */
export async function selectAtomsInRepoScope(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** Required, for the same reason the loaders require it. */
    principal: RecallPrincipal;
    /** What the ladder resolved for this repo, `null` for workspace-only. */
    spaceId: string | null;
  }
): Promise<WorkspaceManifestEntry[]> {
  const { workspaceId, principal, spaceId } = args;

  // Same reasoning as `computeFleetReach`: no `.catch(() => null)`. An empty
  // set here would read as "no rule in this workspace mentions anything this
  // push touched", which is a claim, and an object-store failure must not make it.
  const loaded = await this.loadWorkspaceManifestForRecall(
    workspaceId,
    principal
  );
  const atoms = (loaded?.manifest.atoms ?? []).filter((a) => !isSeedAtom(a));

  return this.filterWorkspaceAtomsByScope(atoms, {
    workspaceId,
    spaceId: spaceId ?? undefined,
  });
}

/**
 * What the next session in one repo is eligible to receive.
 *
 * The page's atom list must equal what a real session in that repo receives, so
 * this runs the recall path's own corpus hygiene, scope filter and
 * `selectAlwaysOnAtoms` under the same caps, and re-derives nothing
 * `buildContextForRun` decides. Three questions: reaches (the eligible set),
 * always-on (injected regardless of ranking) and retrieved per turn (a measurement
 * from `computeLoopMetrics`, not computed here). `spaceId` must come from
 * `resolveContextScope`'s ladder, not `RepoBinding.spaceId`: an unbound repo falls
 * to a later rung and can receive a whole Space.
 */
export async function previewRepoContext(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** Required, for the same reason the loaders require it. */
    principal: RecallPrincipal;
    /** What the ladder resolved for this repo, `null` for workspace-only. */
    spaceId: string | null;
    /**
     * Atom ids the retrieval log says were served in this repo and never cited here.
     * Hydrated against the same scoped set the rungs are counted from, which is the only
     * reason the list can be trusted: an atom served last week and since re-scoped away
     * is not served here, and only the filter that just ran knows that.
     */
    uncitedCandidateIds?: readonly string[];
  }
): Promise<RepoContextPreview> {
  const { workspaceId, principal, spaceId } = args;

  // Same reasoning as `computeFleetReach`: no `.catch(() => null)`. A prompt
  // must never block on a manifest read, but a page that renders "nothing
  // reaches this repo" because the object store was down is making a claim out of a failure.
  const loaded = await this.loadWorkspaceManifestForRecall(
    workspaceId,
    principal
  );

  // Corpus hygiene, identical to `buildContextForRun`.
  const atoms = (loaded?.manifest.atoms ?? []).filter((a) => !isSeedAtom(a));

  // The rungs, each a real pass of the real filter rather than a tag count.
  // Nested by construction - ① ⊆ ② ⊆ ③ - so each rung's own contribution is a
  // subtraction and the arithmetic on screen is the arithmetic here.
  const workspaceOnly = this.filterWorkspaceAtomsByScope(atoms, {
    workspaceId,
  });
  // Scope filter, as in recall: what a session in this repo sees. The viewer-scoped
  // pass and the space pass are the same call, so it is made once and read twice.
  const scoped = this.filterWorkspaceAtomsByScope(atoms, {
    workspaceId,
    spaceId: spaceId ?? undefined,
  });

  // Always-on rules, through the real selector so the caps below are the real caps.
  const pinned = this.pinnedAlwaysOnAtoms(scoped);
  const alwaysOnAtoms = this.selectAlwaysOnAtoms(scoped);

  return {
    reach: {
      workspaceOnly: workspaceOnly.length,
      space: scoped.length - workspaceOnly.length,
      // 0 because it CANNOT be anything else. Slice 4 gave reach a set of
      // SPACES; the tag vocabulary still has no `scope:repo:` arm, so nothing
      // can be scoped to one repo. Structural, not owed - see the type.
      thisRepo: 0,
      total: scoped.length,
    },
    alwaysOn: {
      // Rendered UNNUMBERED. A live bundle prefixes each line with its
      // session's `[#n]` citation handle, which is assigned per session and
      // cannot exist for a preview, so a check can diff atom for atom (and
      // line for line modulo that prefix).
      block:
        alwaysOnAtoms.length > 0 ? this.renderGroupedOutput(alwaysOnAtoms) : '',
      chars: alwaysOnAtoms.reduce(
        (sum, a) => sum + this.renderAtomLine(a).length + 1,
        0
      ),
      atoms: buildInjectedAtomMeta(alwaysOnAtoms),
      // The ceiling that actually bites: the block reaching every session is capped at 5
      // rules / 800 chars and `selectAlwaysOnAtoms` breaks out of its loop silently.
      // Publishing both numbers is the only way a workspace that pinned twelve rules can
      // find out that seven of them never inject.
      pinnedInScope: pinned.length,
      injected: alwaysOnAtoms.length,
      capRules: ALWAYS_ON_MAX_RULES,
      capChars: ALWAYS_ON_MAX_CHARS,
    },
    byType: this.countByType(scoped),
    workspaceAtoms: atoms.length,
    redactedAtoms: loaded?.redactedCount ?? 0,
    uncited: buildUncitedAtoms(scoped, args.uncitedCandidateIds),
  };
}

/**
 * The whole-brain map (god-nodes, Louvain communities, cross-cluster
 * surprises, suggested questions) for the org-brain dashboard. Read-only
 * analytics over the PG-preferred aggregated snapshot (so it sees live
 * backfilled/densified atoms, not the async object-store mirror). Returns `null` for a
 * cold workspace so the dashboard renders an empty state.
 */
export async function getWorkspaceBrainMap(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    hubLimit?: number;
    clusterLimit?: number;
    surpriseLimit?: number;
    membersPerCluster?: number;
    /**
     * The Spaces the caller reaches. Hubs, clusters and
     * surprises each name an atom, so the graph is drawn from these alone.
     */
    readableSpaceIds?: readonly string[];
  }
): Promise<WorkspaceBrainMap | null> {
  const { workspaceId, readableSpaceIds } = args;
  const hubLimit = args.hubLimit ?? BRAIN_MAP_HUB_LIMIT;
  const clusterLimit = args.clusterLimit ?? BRAIN_MAP_CLUSTER_LIMIT;
  const surpriseLimit = args.surpriseLimit ?? BRAIN_MAP_SURPRISE_LIMIT;
  const membersPerCluster =
    args.membersPerCluster ?? BRAIN_MAP_MEMBERS_PER_CLUSTER;

  // `omitEmbeddings`: `analyzeBrain` clusters on edges and tags (`buildAdjacency`,
  // Louvain), and neither it nor anything under `lib/kg/brain-map.ts` reads
  // `atom.embedding`, so loading the vectors would be wasted work.
  const snapshot = await this.getWorkspaceManifestSnapshotPreferred({
    workspaceId,
    omitEmbeddings: true,
    readableSpaceIds,
  });
  if (!snapshot || snapshot.atoms.length === 0) return null;

  // These atoms are workspace knowledge (there is no personal tier), so a rule may
  // legitimately be a hub, part of a cluster or a surprise.
  const atoms = snapshot.atoms;
  if (atoms.length === 0) return null;
  const byId = new Map(atoms.map((atom) => [atom.id, atom] as const));
  const analysis = analyzeBrain(atoms);

  const hubs: BrainMapHub[] = analysis.hubIds
    .slice(0, hubLimit)
    .flatMap((id) => {
      const entry = byId.get(id);
      if (!entry) return [];
      return [
        {
          id,
          title: injectedAtomTitle(entry),
          kind: injectedAtomKind(entry),
          degree: analysis.degree.get(id) ?? 0,
        },
      ];
    });

  const clusters: BrainMapCluster[] = analysis.clusters
    .slice(0, clusterLimit)
    .map((cluster) => {
      const topAtoms: BrainMapClusterMember[] = cluster.atomIds
        .slice(0, membersPerCluster)
        .flatMap((id) => {
          const entry = byId.get(id);
          if (!entry) return [];
          return [
            {
              id,
              title: injectedAtomTitle(entry),
              kind: injectedAtomKind(entry),
            },
          ];
        });
      return {
        id: cluster.community,
        label: topAtoms[0]?.title ?? `Cluster ${cluster.community}`,
        size: cluster.size,
        topAtoms,
      };
    });

  const surprises: BrainMapSurprise[] = analysis.surprises
    .slice(0, surpriseLimit)
    .flatMap((surprise) => {
      const a = byId.get(surprise.aId);
      const b = byId.get(surprise.bId);
      if (!a || !b) return [];
      return [
        {
          aId: surprise.aId,
          aTitle: injectedAtomTitle(a),
          bId: surprise.bId,
          bTitle: injectedAtomTitle(b),
          edgeType: surprise.edgeType,
          weight: round2(surprise.weight),
        },
      ];
    });

  const questions = surprises
    .slice(0, 3)
    .map((s) => `How does "${s.aTitle}" relate to "${s.bTitle}"?`);

  // Per-atom overlay for the graph view (connected atoms only).
  const nodeCommunity: Record<string, number> = {};
  const nodeDegree: Record<string, number> = {};
  for (const id of analysis.hubIds) {
    nodeCommunity[id] = analysis.community.get(id) ?? -1;
    nodeDegree[id] = analysis.degree.get(id) ?? 0;
  }

  const reinforced = atoms.reduce((count, atom) => {
    const createdMs = Date.parse(atom.created);
    const touchedMs = Date.parse(atom.lastAccessedAt);
    const isReinforced =
      Number.isFinite(createdMs) &&
      Number.isFinite(touchedMs) &&
      touchedMs - createdMs > BRAIN_MAP_REINFORCE_EPSILON_MS;
    return count + (isReinforced ? 1 : 0);
  }, 0);

  return {
    totalAtoms: atoms.length,
    totalEdges: analysis.totalEdges,
    clusterCount: analysis.clusterCount,
    reinforcedPct: atoms.length ? round2(reinforced / atoms.length) : 0,
    hubs,
    clusters,
    surprises,
    questions,
    nodeCommunity,
    nodeDegree,
  };
}
