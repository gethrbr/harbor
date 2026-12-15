// `harbor dispute <code> "<why>"`
//
// Somewhere to say a rule is wrong: the refusal's code and a sentence, counted
// beside the rule's fires.
//
// The body is the rule, the bucket the target fell in, the vendor, the mode and
// the typed reason. What was refused stays in `~/.harbor/refusals.json` on this
// machine; the request has no field for it.
//
// A rule id works too, for a rule that never refused anything here: an observe
// rule someone read on the page, or a refusal older than a day.

import { ApiError, apiRequest } from '../api.js';
import { readAuth, resolveCredentials } from '../auth/store.js';
import type { Endpoints } from '../endpoints.js';
import { isBucket, type Bucket } from '../guardrail-drain.js';
import { activeRules, allowOnce, rulesById } from '../guardrail-rules.js';
import { repoOrigin } from '../origin.js';
import { printable } from '../printable.js';
import { NotSignedInError } from './bind.js';

export interface DisputeOptions {
  readonly cwd: string;
  /** A refusal code, or a rule id this repo carries. */
  readonly target: string;
  readonly reason: string;
  readonly endpoints: Endpoints;
  readonly fetchImpl?: typeof fetch;
}

/** Exactly what leaves the machine, and the test asserts on this shape. */
export interface DisputeBody {
  readonly originUrl?: string;
  readonly candidateKey: string;
  readonly guardrailId?: string;
  readonly reason: string;
  readonly mode?: 'OBSERVE' | 'HOLD' | 'BLOCK';
  readonly targetClass?: Bucket;
  readonly vendor?: 'claude' | 'codex' | 'cursor' | 'devin' | 'copilot' | 'gemini' | 'opencode' | 'antigravity';
}

export interface DisputeResult {
  readonly ruleId: string;
  /** Whether the server found a person to tell. */
  readonly notified: boolean;
}

export class DisputeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DisputeError';
  }
}

/** A sentence or two. */
const REASON_MAX = 500;

const WIRE_MODE = { observe: 'OBSERVE', hold: 'HOLD', block: 'BLOCK' } as const;

/** The body for a dispute, from a refusal code or a rule id. Exported for the test. */
export function disputeBody(cwd: string, target: string, reason: string): DisputeBody {
  const why = reason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
  if (why === '') {
    throw new DisputeError('Say what is wrong with the rule: harbor dispute <code> "the release branch allows this"');
  }
  const refusal = allowOnce.findRefusal(target);
  if (refusal !== null) {
    return {
      ...(refusal.originUrl ? { originUrl: refusal.originUrl } : {}),
      candidateKey: refusal.ruleId,
      ...(refusal.guardrailId ? { guardrailId: refusal.guardrailId } : {}),
      reason: why,
      mode: WIRE_MODE[refusal.mode] ?? 'OBSERVE',
      // Only one of the six: the server's schema is strict, and an unknown bucket would
      // refuse the whole dispute over a word the person never typed.
      ...(isBucket(refusal.targetClass) ? { targetClass: refusal.targetClass } : {}),
      vendor: refusal.vendor,
    };
  }
  const originUrl = repoOrigin(cwd);
  const rule = originUrl === '' ? undefined : rulesById(activeRules(originUrl)).get(target);
  if (rule === undefined) {
    throw new DisputeError(
      `"${target}" is neither a refusal code from the last 24 hours on this machine nor a guardrail this repo carries.`
    );
  }
  return {
    originUrl,
    candidateKey: rule.id,
    ...(typeof rule.guardrailId === 'string' ? { guardrailId: rule.guardrailId } : {}),
    reason: why,
    mode: WIRE_MODE[rule.mode] ?? 'OBSERVE',
  };
}

export async function runDispute(opts: DisputeOptions): Promise<DisputeResult> {
  const body = disputeBody(opts.cwd, opts.target, opts.reason);
  const credentials = await resolveCredentials();
  if (!credentials) throw new NotSignedInError();
  const stored = credentials.source === 'file' ? await readAuth() : null;
  const apiBase = (stored?.apiUrl ?? opts.endpoints.apiUrl).replace(/\/$/, '');
  const url = `${apiBase}/workspaces/${encodeURIComponent(credentials.workspaceId)}/context/guardrails/disputes`;
  try {
    const answer = await apiRequest<{ data?: { notified?: number } }>(url, {
      method: 'POST',
      bearer: credentials.runnerToken,
      body,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    const notified = answer?.data?.notified;
    return { ruleId: body.candidateKey, notified: typeof notified === 'number' && notified > 0 };
  } catch (err) {
    if (err instanceof ApiError && err.kind === 'not_found') {
      throw new DisputeError(
        `The workspace has no guardrail "${body.candidateKey}" any more, or this backend predates disputes.`
      );
    }
    throw err;
  }
}

export function renderDispute(result: DisputeResult): string {
  // The rule's id came from the workspace's synced rules, so it is printed clean.
  const rule = printable(result.ruleId);
  return `Sent. The ${rule} guardrail now shows your dispute beside its fires, on the Guardrails page.`;
}
