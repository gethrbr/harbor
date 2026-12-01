import type { PrismaClient } from '@prisma/client';

import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

import {
  AGENT_CLAIM_FILING,
  fileDisputedPair,
  type DisputedPairOutcome,
} from './disputed-pair.service';
import type { WrongFlag } from './session-citation.service';

/**
 * An agent's `wrong:` flag files a disputed pair.
 *
 * At Stop the agent may say a fact it was served is out of date:
 * `harbor-applied: #3 · wrong: #5 deploys moved to ship prod`. The citation
 * row already stores that. This turns it into what a person's in Ask
 * becomes: a proposal carrying the agent's line, paired with the fact as a
 * CONTRADICTS conflict held for an owner (ROUTED). From then on the fact is
 * served with "an agent flagged this out of date on <day>: <line>" until an
 * owner keeps one side, so the next agent sees both. A fact that changed with
 * nobody recording it (a logo URL, say) gets caught by the agent that noticed.
 *
 * Mark only, never retire. One agent can be wrong, so its flag goes to a
 * person and to the fact's line, and nothing is archived on it.
 *
 * Idempotent per (session, fact), because Stop reports are cumulative: every
 * later turn of the session sends the same flag again, and `createProposal`
 * counts each duplicate as one more person agreeing.
 */
export const AGENT_WRONG_FLAG_CAPTURED_BY = 'agent-wrong-flag';

/** The most flags one report can turn into pairs. */
export const MAX_WRONG_FLAG_PAIRS_PER_REPORT = 5;

interface FileAgentWrongFlagsInput {
  workspaceId: string;
  userId: string | null;
  /** The agent session whose report carried the flags. */
  sessionId: string;
  /** Already resolved against the session's served set. */
  flags: readonly WrongFlag[];
}

async function fileOne(
  prisma: PrismaClient,
  input: FileAgentWrongFlagsInput,
  flag: WrongFlag
): Promise<DisputedPairOutcome> {
  // A bare number says only "out of date", which the citation row keeps; the
  // line is the claim an owner judges.
  const { outcome } = await fileDisputedPair(prisma, {
    workspaceId: input.workspaceId,
    userId: input.userId,
    sessionId: input.sessionId,
    atomId: flag.atomId,
    claim: flag.reason,
    capturedBy: AGENT_WRONG_FLAG_CAPTURED_BY,
    // An agent's claim, filed as one: the same detector, confidence and
    // silence the revoke path uses, so the two never drift apart.
    ...AGENT_CLAIM_FILING,
  });
  return outcome;
}

/**
 * File each flag with a reason as a disputed pair. Never throws: a flag that
 * cannot be filed is counted and logged, and the report it rode on stands.
 * Returns how many pairs were filed.
 */
export async function fileAgentWrongFlags(
  prisma: PrismaClient,
  input: FileAgentWrongFlagsInput
): Promise<number> {
  let filed = 0;
  for (const flag of input.flags.slice(0, MAX_WRONG_FLAG_PAIRS_PER_REPORT)) {
    let outcome: DisputedPairOutcome | 'error';
    try {
      outcome = await fileOne(prisma, input, flag);
    } catch (error) {
      outcome = 'error';
      logger.warn('[wrong-flag] pair not filed', {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        atomId: flag.atomId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    counter('kg.citation.wrong_flag_pair', { outcome });
    if (outcome === 'filed') filed++;
  }
  if (filed > 0) {
    logger.info('[wrong-flag] disputed pairs filed', {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      filed,
    });
  }
  return filed;
}
