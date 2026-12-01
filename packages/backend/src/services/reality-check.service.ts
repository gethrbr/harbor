/**
 * The reality triggers: the seam where a real-world signal meets the corpus.
 *
 * A signal (a push, a captured learning, a connector item) fires a scoped check
 * over the atoms it touches and records what reality said about each one:
 * corroborated, contradicted or ambiguous. This file never retires anything
 * itself; subject-death is the detector that does, and it reads these verdicts.
 *
 * No leg calls an LLM per atom. The repo leg is a string scan over the atoms one
 * repo is served, with no model call. The capture leg records classifications
 * already made at admission (see {@link recordCaptureExaminations}).
 */
import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  foldChangedPaths,
  judgeAtomAgainstPush,
  type ChangedPathSets,
  type RealitySignalKind,
  type RealityVerdict,
} from '@/lib/kg/reality-signal';
import {
  currentSignalProvenance,
  productAuthoredOnly,
} from '@/lib/kg/signal-provenance';
import { STORED_FACT_ID_KEY } from '@/lib/kg/stored-values';
import { isConventionAtom, isFactAtom } from '@/lib/types/knowledge-graph';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

import { resolveContextScope } from './context-scope-resolver';
import { serviceRegistry } from './service-registry';

export { foldChangedPaths };

/** What one reality check concluded, as a whole. Returned for the gate and the logs. */
export interface RealityCheckSummary {
  /** Atoms this repo is actually served - the denominator the check ran over. */
  atomsInScope: number;
  /**
   * Of those, the ones this signal actually touched, i.e. that produced a
   * verdict. Most rules name a path this push did not go near; those are not
   * counted.
   */
  atomsTouched: number;
  corroborated: number;
  contradicted: number;
  ambiguous: number;
  /** Rows written. Equals the three counts above; separate so a write failure shows. */
  written: number;
  /** Null when the origin resolved no space - the workspace-only rung. */
  spaceId: string | null;
  /**
   * Subject-death's input: the atoms this signal contradicted whose verdict
   * actually landed in the table.
   *
   * Only persisted ones: `persistChecks` is best-effort per row, and an atom
   * whose verdict failed to write must not be retired without recorded evidence.
   * Each carries its scope tags, which recall honours (not `Convention.spaceIds`),
   * so subject-death does not need a second manifest load.
   */
  contradictedAtoms: ContradictedAtom[];
}

/** One atom a signal contradicted, with everything subject-death needs and nothing more. */
export interface ContradictedAtom {
  readonly atomId: string;
  /** The scope tags recall honours; subject-death's decidability test reads these. */
  readonly tags: readonly string[];
  /** The evidence sentence, copied onward: subject-death must not re-read the upserted row. */
  readonly evidence: string;
  /** The row it mirrors, so a receipt can be joined without parsing an id. */
  readonly conventionId: string | null;
  readonly factId: string | null;
}

const EMPTY_SUMMARY: RealityCheckSummary = {
  atomsInScope: 0,
  atomsTouched: 0,
  corroborated: 0,
  contradicted: 0,
  ambiguous: 0,
  written: 0,
  spaceId: null,
  contradictedAtoms: [],
};

/** One atom's verdict, ready to store. */
interface PendingCheck {
  atomId: string;
  verdict: RealityVerdict;
  evidence: string;
  reference: string | null;
  /** Carried for subject-death's receipt; never stored on the check row itself. */
  tags?: readonly string[];
  conventionId?: string | null;
  factId?: string | null;
}

/**
 * Upsert the verdicts. One row per (workspace, atom, signal kind), so a new
 * signal of the same class replaces the stored verdict rather than appending.
 *
 * It also appends a flip to `atom_reality_flips`, but only when the verdict
 * changes, so re-corroborating unchanged atoms writes nothing. Prior verdicts
 * are read in one batch before the loop (plus one fallback read for atoms the
 * projection has no row for), not per atom.
 *
 * Best-effort per row and never throws: this runs inside a webhook's
 * fire-and-forget, and a failed measurement must not turn the ack into an error.
 */
async function persistChecks(
  workspaceId: string,
  signalKind: RealitySignalKind,
  signalRef: string | null,
  checks: readonly PendingCheck[]
): Promise<PendingCheck[]> {
  // Who is writing. NULL for the product; `gate:<name>` for a process that
  // declared itself through `requireExclusiveDatabase`.
  const authoredBy = currentSignalProvenance();

  // One read for the whole batch - the verdicts as they stand BEFORE this signal.
  const priorVerdict = new Map<string, string>();
  try {
    const prior = await prisma.atomRealityCheck.findMany({
      where: {
        workspaceId,
        signalKind,
        atomId: { in: checks.map((c) => c.atomId) },
      },
      select: { atomId: true, verdict: true },
    });
    for (const row of prior) priorVerdict.set(row.atomId, row.verdict);

    // The projection is a cache (it can be dropped) and the flip log is the
    // record. An atom with no projection row takes its prior verdict from the
    // log, so its next real reversal is not written as a first observation.
    // Rows written by a declared process (a gate) are excluded with
    // `productAuthoredOnly()`, unless the caller is that process.
    const unknown = checks
      .filter((c) => !priorVerdict.has(c.atomId))
      .map((c) => c.atomId);
    if (unknown.length > 0) {
      const history = await prisma.atomRealityFlip.findMany({
        where: {
          AND: [
            { workspaceId, signalKind, atomId: { in: unknown } },
            productAuthoredOnly(),
          ],
        },
        select: { atomId: true, toVerdict: true },
        orderBy: [{ flippedAt: 'desc' }, { id: 'desc' }],
      });
      for (const row of history) {
        if (!priorVerdict.has(row.atomId))
          priorVerdict.set(row.atomId, row.toVerdict);
      }
    }
  } catch (error) {
    // A failed read must not cost us the verdicts themselves. The consequence is
    // that this batch's flips are not recorded - logged, so it is a gap somebody
    // can see rather than a silently-shorter history.
    logger.warn(
      '[reality-check] prior-verdict read failed; flips not recorded',
      {
        workspaceId,
        signalKind,
        error: error instanceof Error ? error.message : String(error),
      }
    );
  }

  const landed: PendingCheck[] = [];
  const flips: {
    workspaceId: string;
    atomId: string;
    signalKind: string;
    fromVerdict: string | null;
    toVerdict: string;
    evidence: string;
    signalRef: string | null;
    reference: string | null;
    authoredBy: string | null;
  }[] = [];

  for (const check of checks) {
    try {
      const data = {
        verdict: check.verdict,
        evidence: check.evidence,
        signalRef,
        reference: check.reference,
        authoredBy,
        checkedAt: new Date(),
      };
      await prisma.atomRealityCheck.upsert({
        where: {
          workspaceId_atomId_signalKind: {
            workspaceId,
            atomId: check.atomId,
            signalKind,
          },
        },
        create: { workspaceId, atomId: check.atomId, signalKind, ...data },
        update: data,
      });
      landed.push(check);

      // The flip test, and it is the whole slice in one line: was the world
      // saying something different a moment ago?
      const before = priorVerdict.get(check.atomId) ?? null;
      if (before !== check.verdict) {
        flips.push({
          workspaceId,
          atomId: check.atomId,
          signalKind,
          fromVerdict: before,
          toVerdict: check.verdict,
          evidence: check.evidence,
          signalRef,
          reference: check.reference,
          authoredBy,
        });
      }
    } catch (error) {
      logger.warn('[reality-check] failed to record a verdict', {
        workspaceId,
        atomId: check.atomId,
        signalKind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (flips.length > 0) {
    try {
      await prisma.atomRealityFlip.createMany({ data: flips });
    } catch (error) {
      logger.warn('[reality-check] failed to append verdict flips', {
        workspaceId,
        signalKind,
        flips: flips.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return landed;
}

/**
 * Signal class 1: a push. The only signal decidable without a model: a file is
 * in the tree at `HEAD` or it is not.
 *
 * It keys on the push event rather than the merge because the push payload
 * carries the `added` / `modified` / `removed` lists, while a merged-PR payload
 * carries only a count of changed files.
 *
 * Called from the webhook controller's `commit_pushed` boundary inside its
 * `fireAndForget`, so the check runs within the webhook's own request path.
 */
export async function runRepoPushRealityCheck(args: {
  workspaceId: string;
  /** The repo's web URL - the same key `RepoBinding.originUrl` stores. */
  originUrl: string;
  changed: ChangedPathSets;
  /** The head commit sha, so a reader can walk back to the push itself. */
  signalRef?: string | undefined;
}): Promise<RealityCheckSummary> {
  const { workspaceId, originUrl, changed } = args;
  if (changed.removed.length === 0 && changed.present.length === 0) {
    return EMPTY_SUMMARY;
  }

  // The ladder, not `RepoBinding.spaceId` (see `previewRepoContext`): an
  // unbound repo can be served a whole Space, so reading the column would check
  // a different set from the one this repo is served.
  //
  // No `userId`: a push arrives on behalf of nobody, so the person's-only-Space
  // rung cannot fire.
  const scope = await resolveContextScope({
    workspaceId,
    originUrl,
    access: 'system',
  });
  const spaceId = scope.resolvedSpaceId;

  const atoms = await serviceRegistry
    .getKnowledgeGraphService()
    .selectAtomsInRepoScope({
      workspaceId,
      principal: systemPrincipal('wt2-repo-push-reality-check'),
      spaceId,
    });

  const checks: PendingCheck[] = [];
  let atomsTouched = 0;
  for (const atom of atoms) {
    const verdict = judgeAtomAgainstPush(atom.body, changed);
    // `null` means this push did not touch this atom, and nothing is written:
    // `unchecked` is the absence of a row, and silence is not corroboration.
    if (!verdict) continue;
    atomsTouched += 1;
    checks.push({
      atomId: atom.id,
      verdict: verdict.verdict,
      evidence: verdict.evidence,
      reference: verdict.reference,
      tags: atom.tags,
      conventionId: isConventionAtom(atom) ? atom.conventionId : null,
      factId: isFactAtom(atom) ? atom[STORED_FACT_ID_KEY] : null,
    });
  }

  const landed = await persistChecks(
    workspaceId,
    'repo_push',
    args.signalRef ?? null,
    checks
  );

  const summary: RealityCheckSummary = {
    atomsInScope: atoms.length,
    atomsTouched,
    corroborated: checks.filter((c) => c.verdict === 'corroborated').length,
    contradicted: checks.filter((c) => c.verdict === 'contradicted').length,
    ambiguous: checks.filter((c) => c.verdict === 'ambiguous').length,
    written: landed.length,
    spaceId,
    // From `landed`, never from `checks`: an atom whose verdict failed to
    // persist must not reach subject-death. See `RealityCheckSummary.contradictedAtoms`.
    contradictedAtoms: landed
      .filter((c) => c.verdict === 'contradicted')
      .map((c) => ({
        atomId: c.atomId,
        tags: c.tags ?? [],
        evidence: c.evidence,
        conventionId: c.conventionId ?? null,
        factId: c.factId ?? null,
      })),
  };

  if (checks.length > 0) {
    counter('kg.reality.check', { signal: 'repo_push' });
    logger.info('[reality-check] push checked', {
      workspaceId,
      originUrl,
      ...summary,
    });
  }
  return summary;
}

/** One atom the contradiction detector actually classified, and how it came out. */
export interface ExaminedAtom {
  readonly atomId: string;
  readonly contradicted: boolean;
}

/**
 * The second leg: an agent capture that was examined against the corpus. The
 * detector's clean verdicts were already bought at admission, so this records
 * them as corroborations at no new cost.
 *
 * Only the classified prefix may be passed in: the detector stops at the first
 * `CONTRADICTS`, and recording later candidates would read silence as
 * corroboration. The caller owns that cut. Pro and above only; free workspaces
 * have no examined set and stay `unchecked`.
 */
export async function recordCaptureExaminations(args: {
  workspaceId: string;
  examined: readonly ExaminedAtom[];
  /** The capture that fired it, so the evidence points at something real. */
  signalRef?: string | undefined;
  /** Human label for the source ("a learning recorded by an agent session"). */
  sourceLabel?: string | undefined;
  /**
   * Which class of signal this examination belongs to: `capture_examination`
   * (an agent recorded a learning, the default) or `connector_item` (an item
   * arriving from Slack, Notion, Linear or a merged PR).
   */
  signalKind?: RealitySignalKind | undefined;
}): Promise<RealityCheckSummary> {
  const { workspaceId, examined } = args;
  if (examined.length === 0) return EMPTY_SUMMARY;

  const source = args.sourceLabel ?? 'a learning recorded by an agent session';
  const checks: PendingCheck[] = examined.map((atom) => ({
    atomId: atom.atomId,
    verdict: atom.contradicted
      ? ('contradicted' as const)
      : ('corroborated' as const),
    evidence: atom.contradicted
      ? `${source} was examined against this rule and CONTRADICTS it.`
      : `${source} was examined against this rule and did not contradict it.`,
    reference: null,
  }));

  const signalKind: RealitySignalKind =
    args.signalKind ?? 'capture_examination';
  const landed = await persistChecks(
    workspaceId,
    signalKind,
    args.signalRef ?? null,
    checks
  );

  if (landed.length > 0) counter('kg.reality.check', { signal: signalKind });
  return {
    atomsInScope: examined.length,
    atomsTouched: examined.length,
    corroborated: checks.filter((c) => c.verdict === 'corroborated').length,
    contradicted: checks.filter((c) => c.verdict === 'contradicted').length,
    ambiguous: 0,
    written: landed.length,
    spaceId: null,
    // Deliberately empty: this leg's contradiction is a language model's verdict
    // about a pair of sentences, evidence about the corpus rather than a fact
    // outside it. Subject-death only acts on the repo leg, where a deleted file
    // is decidable; feeding it here would let a classifier delete a rule.
    contradictedAtoms: [],
  };
}
