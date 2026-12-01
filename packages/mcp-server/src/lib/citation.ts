// Citations: how an agent reports which recalled facts it used.
//
// The `<knowledge_graph>` block numbers each fact `[#7]`. Tools the agent
// already calls (`record-learning.ts`, `get-knowledge.ts`) take optional
// `applied`, `noise` and `wrong` arguments, and this file forwards them to the
// backend without blocking the call. A separate citation tool would depend on
// the model remembering to call it.
//
// Guarantees: (1) a report never fails the call that carries it; (2) it sends
// only the numbers, which the backend resolves against what it served the
// token's session; (3) with no token there is no session, so nothing is sent.

import type { AgentContext } from '../types/index.js';
import { z } from 'zod';
import { isPlainClient } from '../auth/mcp-profile.js';
import { buildProxyHeaders } from './proxy-fetch.js';
import { logger } from './logger.js';

/** Matches the backend's `MAX_CITED_ORDINALS`; the server truncates too. */
const MAX_APPLIED = 100;

/** Shared Zod-facing description so every carrier documents `applied` identically. */
export const APPLIED_ARG_DESCRIPTION =
  'Optional. The `[#n]` numbers from the <knowledge_graph> block whose facts you actually applied in this work (e.g. [3, 7]). Only the numbers you genuinely used: this measures which recalled knowledge was useful, so listing everything is as unhelpful as listing nothing. Omit if none applied.';

/** The `applied` argument itself, so both carriers declare it identically. */
export const APPLIED_ARG = z
  .array(z.number().int().positive())
  .max(MAX_APPLIED)
  .optional()
  .describe(APPLIED_ARG_DESCRIPTION);

// The hook's other two answers, for agents that have no hook. A `wrong` with
// a reason marks the fact disputed on the backend.

export const NOISE_ARG_DESCRIPTION =
  'Optional. The `[#n]` numbers from the <knowledge_graph> block you did not need: they did not apply to this work, or you already knew them. Omit if none.';

export const NOISE_ARG = z
  .array(z.number().int().positive())
  .max(MAX_APPLIED)
  .optional()
  .describe(NOISE_ARG_DESCRIPTION);

export const WRONG_ARG_DESCRIPTION =
  'Optional. Facts from the <knowledge_graph> block that are out of date, each with one line on why, e.g. [{ "n": 5, "why": "deploys moved to the release workflow" }]. Harbor marks the fact disputed. Omit if none.';

/** The longest `why` passed on, so a flag cannot carry megabytes into the backend. */
export const MAX_WHY_LENGTH = 500;

// `why` is optional although the description asks for it: a missing field
// would fail the tool call. The backend files no dispute for a flag without one.
export const WRONG_ARG = z
  .array(z.object({ n: z.number().int().positive(), why: z.string().optional() }))
  .max(MAX_APPLIED)
  .optional()
  .describe(WRONG_ARG_DESCRIPTION);

/** The three arguments every carrier offers the citing clients, together. */
export const CITATION_ARGS = { applied: APPLIED_ARG, noise: NOISE_ARG, wrong: WRONG_ARG };

/** What the agent passed on one call, as the carriers receive it. */
export interface AgentVerdicts {
  applied?: number[];
  noise?: number[];
  wrong?: Array<{ n: number; why?: string }>;
}

/**
 * The MCP clients offered the citation arguments, by `clientInfo.name`. Keep
 * it in step with the backend's `TERMINAL_AGENT_CLIENTS`
 * (`surface-transport.ts`), which decides who is asked to cite. Plain clients
 * are never offered them, whatever name they send: the arguments are
 * measurement, not part of the tool, and such a client may print them into its
 * answer.
 */
const CITING_CLIENTS: ReadonlySet<string> = new Set(['claude-code']);

export function offersAppliedArg(ctx: AgentContext): boolean {
  if (isPlainClient(ctx)) return false;
  return ctx.clientName !== undefined && CITING_CLIENTS.has(ctx.clientName);
}

const positiveOrdinals = (values: number[] | undefined): number[] =>
  (values ?? []).filter((n) => Number.isInteger(n) && n > 0).slice(0, MAX_APPLIED);

/** Report the numbers the agent named. Never throws; callers do not await it. */
export function reportCitation(ctx: AgentContext, verdicts: AgentVerdicts): void {
  // Without a token the backend cannot tell which session this was.
  if (!ctx.rawToken) return;

  const ordinals = positiveOrdinals(verdicts.applied);
  const noise = positiveOrdinals(verdicts.noise);
  const wrong = (verdicts.wrong ?? [])
    .filter((flag) => Number.isInteger(flag.n) && flag.n > 0)
    .slice(0, MAX_APPLIED)
    // Cut, not refused: a citation never fails the call (guarantee 1).
    .map((flag) => ({ ordinal: flag.n, reason: (flag.why ?? '').slice(0, MAX_WHY_LENGTH) }));
  if (ordinals.length === 0 && noise.length === 0 && wrong.length === 0) return;

  const apiUrl = process.env.API_URL || 'http://localhost:3000';
  const mcpSecret = process.env.MCP_SECRET ?? '';

  void fetch(`${apiUrl}/v1/mcp-proxy/context/citation`, {
    method: 'POST',
    headers: buildProxyHeaders({ ctx, mcpSecret }),
    // `applied` is always sent, even empty: an older backend requires it.
    body: JSON.stringify({
      applied: ordinals,
      ...(noise.length > 0 ? { noise } : {}),
      ...(wrong.length > 0 ? { wrong } : {}),
    }),
  }).catch((err: unknown) => {
    // Logged, not silent: a channel that quietly stops looks exactly like
    // agents that stopped citing.
    logger.warn('[citation] failed to report applied ordinals', {
      error: err instanceof Error ? err.message : 'unknown',
    });
  });
}
