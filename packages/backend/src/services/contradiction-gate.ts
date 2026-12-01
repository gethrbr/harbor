import {
  ConflictEntityType,
  ContextScopeLevel,
  type ConventionCategory,
} from '@prisma/client';

import { conventionAtomKey, factAtomKey } from '@/lib/kg/atom-keys';
import type { ConflictLabel } from '@/lib/kg/conflict-classifier';
import {
  CAPTURE_SIGNAL_KIND,
  type RealitySignalKind,
} from '@/lib/kg/reality-signal';
import { reportSensorSweep } from '@/lib/kg/sensor-sweep-outcome';
import logger from '@/lib/utils/logger';

import type { IncumbentEntityType } from './conflict-incumbent';
import {
  agentAnswerJudge,
  conflictModelAvailable,
} from './contradiction.service';
import { recordCaptureExaminations } from './reality-check.service';
import { serviceRegistry } from './service-registry';

/** The gate verdict the two auto-insert sites consume. */
export interface ContradictsLiveAtomResult {
  contradicts: boolean;
  /**
   * The live atom the challenger contradicts. Present only on the semantic path
   * (flag on); the lexical fallback never sets it. So "incumbent present" is a
   * reliable proxy for "the 4-way defeasible classifier ran," which the
   * auto-record seam gates on: a pure-Levenshtein near-dupe must never be
   * recorded as a routed *semantic* conflict.
   *
   * `entityType` says which table `id` is in: a
   * capture can contradict a fact (`Fact`) as well as a rule.
   */
  incumbent?: { id: string; body: string; entityType: IncumbentEntityType };
  /**
   * Stage-1 similarity of the winning candidate, forwarded only on the semantic
   * path (undefined on the lexical fallback, like `incumbent`). The auto-record
   * seam persists it as `AtomConflict.score` for detector-quality eval/audit.
   */
  score?: number;
  /**
   * The strongest non-contradicting relationship the classifier found.
   *
   * Exactly one caller branches on it: the capture hold in
   * `learning-capture.service.ts`, which holds a capture whose neighbour scores at
   * or above `NEIGHBOUR_HOLD_MIN_SCORE`. It branches on the score, never on the
   * label, which is too unreliable to act on.
   */
  nearest?: {
    label: 'DUPLICATE' | 'REFINES';
    conventionId: string;
    score: number;
  };
}

/**
 * Classify what the admission window could not see, and record it.
 * Then ask the same question of the table admission cannot see at all. Two
 * pools: the conventions outside the admission window, and the Fact rows,
 * which no admission pool covers.
 *
 * Split out of {@link resolveContradictsLiveAtom} rather than inlined for one
 * reason worth stating: it is the only part of this file that must be able to
 * fail without anybody noticing. The admission verdict above it is a product
 * decision; this is a measurement, and the rule is that a measurement must
 * never cost a decision. So every path out of here is a `void`, and the caller
 * gets nothing back it could branch on.
 *
 * That void is why each arm reports itself. With nothing returned, a swallowed
 * failure and an unwired sensor would leave the same absence in
 * `atom_reality_checks`. `reportSensorSweep` is a process-local reader, not a
 * return value: the server installs no listener, and the caller still gets
 * nothing it could branch on. See `lib/kg/sensor-sweep-outcome.ts`.
 *
 * Awaited, not fired and forgotten. `void sweep()` would spare capture the
 * latency, but an un-awaited promise on a request path makes the gate
 * untestable and lets a serverless process drop work at the end of a request.
 * The latency is bounded (at most `SENSOR_CLASSIFY_MAX_CANDIDATES` classify
 * calls, and zero when the two narrows agree).
 */
async function sweepSensorPool(args: {
  workspaceId: string;
  body: string;
  category: ConventionCategory | null;
  realitySource: {
    label: string;
    ref?: string | undefined;
    kind?: RealitySignalKind | undefined;
  };
  alreadyExamined: ReadonlySet<string>;
  /** Fact ids the capture's fact admission pass already classified. */
  alreadyExaminedFacts: ReadonlySet<string>;
}): Promise<void> {
  const input = {
    workspaceId: args.workspaceId,
    body: args.body,
    category: args.category,
    target: {
      scopeLevel: ContextScopeLevel.WORKSPACE,
      spaceId: null,
    },
  };
  const signalKind =
    args.realitySource.kind !== undefined
      ? { signalKind: args.realitySource.kind }
      : {};

  // The evidence sentence names the source, not the sweep: a reader of
  // `atom_reality_checks` is owed what happened in the world, and what happened
  // is that an agent recorded a learning. Which read surfaced the rule is our
  // plumbing, not their receipt.
  const record = (
    examined: Array<{ atomId: string; contradicted: boolean }>
  ): Promise<unknown> =>
    recordCaptureExaminations({
      workspaceId: args.workspaceId,
      sourceLabel: args.realitySource.label,
      signalRef: args.realitySource.ref,
      signalKind: args.realitySource.kind,
      examined,
    });

  // Two arms, two try blocks. They read different tables; folding them into
  // one `try` would let a failure in either erase the coverage the other had
  // already earned, recorded as a silent "nothing was examined".
  try {
    const examined = await serviceRegistry
      .getContradictionService()
      .examineSensorPool(input, {
        alreadyExamined: args.alreadyExamined,
        ...signalKind,
      });
    if (examined.length > 0) {
      await record(
        examined.map((e) => ({
          atomId: conventionAtomKey(e.conventionId),
          contradicted: e.contradicted,
        }))
      );
    }
    reportSensorSweep({
      arm: 'convention',
      workspaceId: args.workspaceId,
      examined: examined.length,
      error: null,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[contradiction-gate] sensor sweep failed', {
      workspaceId: args.workspaceId,
      error: message,
    });
    // Reported on both paths: an arm that threw and an arm that was never wired
    // would leave the same absence in `atom_reality_checks`. See `lib/kg/sensor-sweep-outcome.ts`.
    reportSensorSweep({
      arm: 'convention',
      workspaceId: args.workspaceId,
      examined: 0,
      error: message,
    });
  }

  // The same sweep over the row type connectors produce.
  // `draftFactFor` mints `Fact` rows and no admission pool holds one,
  // so this arm is the only check `ka_tmem_*` atoms get. Sensor-only by
  // construction (the arm returns no boolean at all), so it can add coverage and
  // can never move what was admitted. Admission asks its own fact question through
  // `detectContradictedFact`, and this arm skips that pair.
  try {
    const examinedTm = await serviceRegistry
      .getContradictionService()
      .examineFactSensorPool(input, {
        alreadyExamined: args.alreadyExaminedFacts,
        ...signalKind,
      });
    if (examinedTm.length > 0) {
      await record(
        examinedTm.map((e) => ({
          atomId: factAtomKey(e.factId),
          contradicted: e.contradicted,
        }))
      );
    }
    reportSensorSweep({
      arm: 'fact',
      workspaceId: args.workspaceId,
      examined: examinedTm.length,
      error: null,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[contradiction-gate] fact sensor sweep failed', {
      workspaceId: args.workspaceId,
      error: message,
    });
    reportSensorSweep({
      arm: 'fact',
      workspaceId: args.workspaceId,
      examined: 0,
      error: message,
    });
  }
}

/**
 * Whether the contradiction detector's model-backed uses run (one LLM classify
 * call per surfaced candidate): the connector inlet, the sensor sweeps,
 * supersession, the LLM merge draft and the semantic conflict preview. The
 * edition decides (`UsageCaps.conflictCheck`); the local edition runs them. A
 * failed lookup returns `false` (the lexical path) rather than throwing, so a
 * transient blip degrades the gate instead of aborting it.
 *
 * Not the capture hold: {@link resolveContradictsLiveAtom} asks
 * {@link isCaptureInlet} before this, so the capture inlet always crosses over.
 */
export async function isContradictionDetectorEntitled(
  _workspaceId: string
): Promise<boolean> {
  return true;
}

/**
 * The single `contradictsLiveAtom` verdict the KG auto-insert
 * gate consumes. The two-stage semantic detector runs for:
 *
 *   the capture inlet always, or any inlet with the conflict check on
 *     → two-stage semantic detector (ContradictionService.detectContradictsLiveAtom):
 *       recall-tuned lexical/negation + embedding narrow → 4-way defeasible
 *       classifier. Catches value-swaps and negations the ≥0.8 lexical check slips
 *       under, while a REFINES/DUPLICATE/UNRELATED verdict does not false-flag.
 *   the connector inlet with the conflict check off (or a lookup failure)
 *     → the pure-lexical near-dupe check (Levenshtein ≥ 0.8, same category).
 *       A lookup blip degrades safely to it.
 *
 * The capture inlet always gets the hold, its conflict row and a merge box,
 * which is what review is for. The sensor sweep below follows the conflict
 * check, since without it the sweep would be extra classify calls for a
 * measurement.
 *
 * Gated by the edition's caps, not by an env var: the loop is on by default.
 * Every classify call is metered against the workspace's cost ceiling.
 *
 * The detector's scope target defaults to WORKSPACE, whose cascade also covers
 * every Space's overrides of the same rule. The capture inlet passes its own
 * Space instead: captures are filed into Spaces, and a rule in a different
 * Space is not one a Space capture can contradict. Callers keep their
 * own best-effort try/catch: any failure here must fall back to the safe
 * manual-capture path, never a bad auto-promote.
 */
export async function resolveContradictsLiveAtom(args: {
  workspaceId: string;
  body: string;
  category: ConventionCategory | null;
  /**
   * Where the challenger would land, which decides the rules it can collide
   * with (`cascadeScopes`). Absent means WORKSPACE, which meets every Space's
   * overrides too. The capture inlet passes its Space, so a Space capture is
   * compared with that Space and the workspace-wide rules only.
   */
  target?:
    | { scopeLevel: ContextScopeLevel; spaceId: string | null }
    | undefined;
  /**
   * What the incoming item was, for the evidence sentence a receipt will
   * quote ("a Notion page", "a merged PR's discussion"). Absent on paths that
   * are not connector-fed, which is also how they opt out of recording.
   *
   * `kind` is which signal class the caller is, defaulting to
   * `capture_examination` for the two agent paths. The
   * connector inlet passes `connector_item`, which is what lets the coverage
   * gate ask *"has anything ever checked what Slack sent us?"* and get an
   * answer that is not confounded with the agent's own captures.
   */
  realitySource?:
    | {
        label: string;
        ref?: string | undefined;
        kind?: RealitySignalKind | undefined;
      }
    | undefined;
  /**
   * With no AI key, the recording agent's labels for the rules and fact it was
   * shown (`neighboursToCheck`), by id. They stand in for the classifier; with
   * a key they are ignored and the model decides.
   */
  agentAnswers?: ReadonlyMap<string, ConflictLabel> | undefined;
}): Promise<ContradictsLiveAtomResult> {
  // With no key the classifier cannot run. The agent's answers judge instead;
  // a caller with none takes the lexical check below.
  const modelless = !conflictModelAvailable();
  const judge =
    modelless && args.agentAnswers
      ? agentAnswerJudge(args.agentAnswers)
      : undefined;
  if (!modelless || judge) {
    const contradictionService = serviceRegistry.getContradictionService();
    const detectorInput = {
      workspaceId: args.workspaceId,
      body: args.body,
      category: args.category,
      target: args.target ?? {
        scopeLevel: ContextScopeLevel.WORKSPACE,
        spaceId: null,
      },
    };
    // With a key, the call is unchanged; only a keyless capture passes a judge.
    const verdict = judge
      ? await contradictionService.detectContradictsLiveAtom(
          detectorInput,
          judge
        )
      : await contradictionService.detectContradictsLiveAtom(detectorInput);

    // And then the facts. Capture inlet only: a
    // person's correction is what reverses a fact, while a connector item is
    // bulk text that would pay a classify call each to hold nothing. Asked
    // only when no rule was contradicted, so a capture holds on one incumbent.
    const factVerdict = !verdict.contradicts
      ? judge
        ? await contradictionService.detectContradictedFact(
            detectorInput,
            judge
          )
        : await contradictionService.detectContradictedFact(detectorInput)
      : undefined;

    // Record what reality just said about the incumbents. One writer, at
    // the gate rather than at its two call sites, so a third auto-insert path
    // gets the corroboration for free instead of forgetting it.
    //
    // `gateNarrow` scores convention rows, so `examined[].conventionId` is a
    // `Convention.id`, never `kg_atoms.id`. Storing it raw would key every row
    // to something no atom join can find, and `mirrorCoverage` would read a
    // confident 0 forever while looking like it worked.
    // An agent's answer about its own capture is not a reality signal about the
    // rule, so only the model's verdicts are recorded as examinations.
    if (
      !judge &&
      args.realitySource &&
      (verdict.examined?.length || factVerdict?.examined.length)
    ) {
      await recordCaptureExaminations({
        workspaceId: args.workspaceId,
        sourceLabel: args.realitySource.label,
        signalRef: args.realitySource.ref,
        signalKind: args.realitySource.kind,
        examined: [
          ...(verdict.examined ?? []).map((e) => ({
            atomId: conventionAtomKey(e.conventionId),
            contradicted: e.contradicted,
          })),
          ...(factVerdict?.examined ?? []).map((e) => ({
            atomId: factAtomKey(e.factId),
            contradicted: e.contradicted,
          })),
        ],
      }).catch((error: unknown) => {
        // A measurement must never be able to fail an admission decision. The
        // gate's own contract is that any failure falls back to the safe manual
        // path; a recording failure must not even do that much.
        logger.warn('[contradiction-gate] reality recording failed', {
          workspaceId: args.workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    // The sweep the admission window structurally cannot do.
    //
    // Reached only when the caller opted into recording, exactly like the
    // block above: `realitySource` is how a path says *"I am a reality signal"*,
    // and a path that is not recording must not be made to pay for classify calls
    // whose verdicts nobody stores.
    //
    // The admission verdict is already decided at this point and is not read
    // again below. That ordering is the safety property: this sweep can add
    // coverage and can never change what was admitted.
    //
    if (args.realitySource && !modelless) {
      await sweepSensorPool({
        workspaceId: args.workspaceId,
        body: args.body,
        category: args.category,
        realitySource: args.realitySource,
        alreadyExamined: new Set(
          (verdict.examined ?? []).map((e) => e.conventionId)
        ),
        alreadyExaminedFacts: new Set(
          (factVerdict?.examined ?? []).map((e) => e.factId)
        ),
      });
    }

    // The silent week's only output. Ids and a label, never the two rule
    // bodies: the pair is re-readable from the ids, and a rule body is the
    // workspace's own text.
    if (verdict.nearest) {
      logger.info(
        '[contradiction-gate] non-contradicting neighbour (watching)',
        {
          workspaceId: args.workspaceId,
          label: verdict.nearest.label,
          conventionId: verdict.nearest.conventionId,
          score: verdict.nearest.score,
        }
      );
    }

    if (factVerdict?.incumbent) {
      const { id, body, score } = factVerdict.incumbent;
      return {
        contradicts: true,
        incumbent: { id, body, entityType: ConflictEntityType.FACT },
        score,
        nearest: verdict.nearest,
      };
    }
    // The agent's answers may only make the gate stricter than the lexical
    // check a keyless caller gets anyway: a near-duplicate it called new or
    // narrower still waits for a person. One it called the same rule folds into
    // that rule below, which puts nothing new live.
    if (judge && !verdict.contradicts) {
      const nearDupes = await serviceRegistry
        .getRecommendationService()
        .findContradictingActiveConventions({
          workspaceId: args.workspaceId,
          category: args.category,
          body: args.body,
        });
      const unexplained = nearDupes.filter(
        (rule) => args.agentAnswers?.get(rule.id) !== 'DUPLICATE'
      );
      if (unexplained.length > 0) return { contradicts: true };
    }
    return {
      contradicts: verdict.contradicts,
      incumbent: verdict.incumbent && {
        ...verdict.incumbent,
        entityType: ConflictEntityType.CONVENTION,
      },
      score: verdict.score,
      nearest: verdict.nearest,
    };
  }

  // The connector inlet with the conflict check off (or a caps-lookup failure):
  // the lexical near-dupe check, which has no examined set at all. The sensor
  // sweep is not run here, because the workspace does not run the detector.
  // Coverage for this channel is zero, which `mirrorCoverage` renders as
  // `unchecked` rather than as clean.
  const contradicting = await serviceRegistry
    .getRecommendationService()
    .findContradictingActiveConventions({
      workspaceId: args.workspaceId,
      category: args.category,
      body: args.body,
    });
  // Lexical fallback: a boolean near-dupe verdict with no incumbent, so the
  // auto-record seam (which requires an incumbent) never fires off it.
  return { contradicts: contradicting.length > 0 };
}
