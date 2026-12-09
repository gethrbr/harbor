// The knowledge manager's read behind `harbor guardrails suggestions`: the
// same `/knowledge/*` route the app's Guardrails page reads, with this
// machine's saved runner token.
// Their tests mock this module; nothing here holds state.

import { ApiError, apiRequest } from '../api.js';
import type { Session } from '../console-api.js';
import type { Finding, FindingOption } from './contract.js';

const knowledge = (s: Session, path: string): string => `${s.apiUrl.replace(/\/+$/, '')}/knowledge${path}`;

async function read<T>(s: Session, path: string): Promise<T> {
  return apiRequest<T>(knowledge(s, path), { bearer: s.token, timeoutMs: 60_000 });
}

/**
 * A command agents ran though a rule says not to (`GET /knowledge/ran-against-rules`,
 * `backend/src/knowledge/ran-against-rules.ts`). Adding it is the finding's
 * own Block choice, the decision Needs you makes.
 */
export interface RanAgainstRule {
  readonly finding: Finding;
  readonly option: FindingOption;
  readonly command: string;
  readonly message: string;
  readonly rule: string;
  readonly times: number;
}

export async function ranAgainstRules(s: Session): Promise<RanAgainstRule[]> {
  let rows: unknown;
  try {
    rows = await read<unknown>(s, '/ran-against-rules');
  } catch (err) {
    // An app from before this route: it offers none, and the rest of the list still shows.
    if (err instanceof ApiError && err.status === 404) return [];
    throw err;
  }
  return Array.isArray(rows) ? (rows as RanAgainstRule[]).filter((r) => typeof r?.finding?.id === 'string') : [];
}
