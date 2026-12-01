/**
 * From a correction the person typed to their agent to a rule the workspace keeps.
 *
 * The prompt hook posts the correction with the agent's last answer to
 * `POST /context/correction`; the controller answers 202 and hands the read to
 * this queue, so the person's next prompt never waits on a model call. The
 * read (`readCorrection`) is exported on its own for the tests and the proof
 * script, with the queue around it.
 *
 * One saying is enough: a person who says a correction should not have to say
 * it twice. The rule is captured on the normal
 * path as a rule the person said: in hybrid or auto it goes live on trial at
 * once, a rule it reverses is replaced under the newest-wins policy, a rule
 * it restates is reinforced, and in manual it waits in Review as the person's
 * own words. Nothing is counted and nothing is approved on anyone's behalf.
 *
 * Outcomes:
 *   - `skipped`: the gate, the setting, no answer to read the reply with, the
 *     daily cap (`budget`), or a person past the edition's daily count
 *     (`allowance`).
 *   - `no_rule`: the reply carried no standing rule. Most replies.
 *   - `live`: the rule went live, on trial.
 *   - `replaced`: it went live in the place of the rule it reversed.
 *   - `held`: it waits in Review (manual, risky content, no Space).
 *   - `reinforced`: it restated a rule already live, which got stronger.
 *   - `dismissed_before`: a person dismissed this rule before; not re-proposed.
 */
import { PIIMaskingContext, maskWith } from '@harbor/ai';
import { LearningKind } from '@prisma/client';

import {
  CORRECTION_REPLY_MAX_CHARS,
  detectCorrectionRule,
  typedProse,
  worthReading,
} from '@/lib/kg/correction-rule';
import { rememberStatedLines, statedLineHash } from '@/lib/kg/stated-by';
import { readWorkspaceRoster, registerRoster } from '@/lib/kg/workspace-people';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { captureLearning } from '@/services/learning-capture.service';

export interface CorrectionReport {
  workspaceId: string;
  userId: string;
  sessionId: string;
  originUrl?: string;
  agent?: string;
  /** What the person typed (the hook cut pasted blocks and redacted secrets); cut again here. */
  said: string;
  /** The tail of the agent's last answer, or null when the client had no transcript. */
  answer: string | null;
}

type CorrectionOutcome =
  | {
      status: 'skipped';
      why: 'gate' | 'setting_off' | 'no_answer' | 'budget' | 'allowance';
    }
  | { status: 'no_rule'; why: string }
  | { status: 'live'; rule: string; conventionId: string }
  | {
      status: 'replaced';
      rule: string;
      conventionId: string;
      replacedId: string;
    }
  | { status: 'held'; rule: string; chunkId: string; holdReason: string | null }
  | { status: 'reinforced'; rule: string; atomId: string }
  | { status: 'dismissed_before'; rule: string; recommendationId: string };

/** How many reads run at once, and how many may wait. Past that, a report is dropped and logged. */
export const CORRECTION_MAX_RUNNING = 3;
export const CORRECTION_MAX_WAITING = 100;
/**
 * How many of the waiting places one workspace may hold. Security #105: the
 * queue is one per process and shared by every workspace, so one person could
 * fill it and every other company's corrections were dropped. 5, because
 * reports only wait while 3 reads are already running, and a person sends at
 * most one per prompt: past 5 waiting, a workspace is sending faster than its
 * people type.
 */
export const CORRECTION_MAX_WAITING_PER_WORKSPACE = 5;

/** Whether this workspace reads corrections at all. Default on. */
export async function learnsFromCorrections(
  workspaceId: string
): Promise<boolean> {
  const row = await prisma.workspaceAgentSettings.findUnique({
    where: { workspaceId },
    select: { learnFromCorrections: true },
  });
  return row?.learnFromCorrections ?? true;
}

/**
 * One correction, read to the end. Throws only on a failure the caller should
 * see (a model or database error); every decided case is an outcome.
 */
export async function readCorrection(
  report: CorrectionReport
): Promise<CorrectionOutcome> {
  // Only the words the person typed reach the model, the vouching and the
  // record. A pasted block, a fence or a host tag is cut first, so a log, a
  // review comment or a file a different author wrote is never read as a rule the
  // person stated. The hook cuts the same; this is the server's own copy.
  const said = typedProse(report.said).slice(0, CORRECTION_REPLY_MAX_CHARS);
  if (!worthReading(said)) return { status: 'skipped', why: 'gate' };
  // Without the answer the model reads the reply blind: a replay without it
  // doubled the false fires, and a false fire now goes live on trial. A
  // client that sends none (Codex, Cursor) waits for its hook to carry it.
  if (report.answer === null) return { status: 'skipped', why: 'no_answer' };
  if (!(await learnsFromCorrections(report.workspaceId))) {
    return { status: 'skipped', why: 'setting_off' };
  }

  // Masked under the workspace's people: a bare context covers third-party
  // identifiers only, and the agent's answer can name people.
  const pii = new PIIMaskingContext();
  registerRoster(pii, await readWorkspaceRoster(report.workspaceId));
  const verdict = await detectCorrectionRule(
    { reply: said, answer: report.answer },
    {
      pii: maskWith(pii),
      meter: {
        workspaceId: report.workspaceId,
        userId: report.userId,
        feature: 'correction_rule',
      },
    }
  );
  if (!verdict.standing) return { status: 'no_rule', why: verdict.why };

  // The hook sent the person's own words, so vouch for them the way the
  // session-event path does for a stated line: the capture's `statedBy`
  // attestation then passes, the rule is theirs on the record, and a repeat
  // of a rule already live reinforces it instead of waiting.
  const hash = statedLineHash(said);
  if (hash !== null) {
    await rememberStatedLines(
      { workspaceId: report.workspaceId, userId: report.userId },
      [hash]
    );
  }

  const rule = verdict.rule;
  const outcome = await captureLearning({
    workspaceId: report.workspaceId,
    userId: report.userId,
    sessionId: report.sessionId,
    kind: verdict.kind === 'FACT' ? LearningKind.FACT : LearningKind.CONVENTION,
    content: rule,
    evidence: { statedBy: said },
    originUrl: report.originUrl,
    hasSidebar: false,
    // The words are the person's; the sentence is the model's. On trial, so
    // a misread fades on its own if no agent ever applies it.
    trial: true,
  });
  if (outcome.status === 'reinforced') {
    return { status: 'reinforced', rule, atomId: outcome.atomId };
  }
  if (outcome.status === 'dismissed_before') {
    return {
      status: 'dismissed_before',
      rule,
      recommendationId: outcome.recommendationId,
    };
  }
  if (outcome.autoPromoted && outcome.conventionId) {
    if (outcome.replacedByCorrection) {
      return {
        status: 'replaced',
        rule,
        conventionId: outcome.conventionId,
        replacedId: outcome.replacedByCorrection.incumbentId,
      };
    }
    return { status: 'live', rule, conventionId: outcome.conventionId };
  }
  return {
    status: 'held',
    rule,
    chunkId: outcome.chunk.id,
    holdReason: outcome.holdReason ?? null,
  };
}

let running = 0;
const waiting: CorrectionReport[] = [];

async function runOne(report: CorrectionReport): Promise<void> {
  running += 1;
  try {
    const outcome = await readCorrection(report);
    logger.info('[correction] read', {
      workspaceId: report.workspaceId,
      sessionId: report.sessionId,
      agent: report.agent ?? null,
      saidChars: report.said.length,
      answerChars: report.answer?.length ?? 0,
      status: outcome.status,
      ...(outcome.status === 'skipped' && { why: outcome.why }),
      ...(outcome.status === 'held' && { holdReason: outcome.holdReason }),
    });
  } catch (error) {
    logger.warn('[correction] read failed', {
      workspaceId: report.workspaceId,
      sessionId: report.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    running -= 1;
    const next = waiting.shift();
    if (next) void runOne(next);
  }
}

/**
 * Hand a correction to the queue. Returns at once; the read runs after the
 * response has gone back to the hook.
 */
export function queueCorrectionRead(
  report: CorrectionReport
): 'queued' | 'dropped' {
  if (running < CORRECTION_MAX_RUNNING) {
    void runOne(report);
    return 'queued';
  }
  const waitingHere = waiting.filter(
    (queued) => queued.workspaceId === report.workspaceId
  ).length;
  if (
    waiting.length >= CORRECTION_MAX_WAITING ||
    waitingHere >= CORRECTION_MAX_WAITING_PER_WORKSPACE
  ) {
    logger.warn('[correction] queue full, report dropped', {
      workspaceId: report.workspaceId,
      waiting: waiting.length,
      waitingHere,
    });
    return 'dropped';
  }
  waiting.push(report);
  return 'queued';
}

/** For tests: the queue's current shape. */
export function correctionQueueState(): { running: number; waiting: number } {
  return { running, waiting: waiting.length };
}
