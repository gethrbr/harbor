// The knowledge manager's routes, as the CLI calls them: the same
// `/knowledge/*` routes the app's Needs you and History pages call, with this
// machine's saved runner token, so the terminal and the app are two doors to
// one server. `harbor needs` and `harbor history` use these; their tests mock
// this module, and nothing here holds state.

import { ApiError, apiRequest } from '../api.js';
import type { Session } from '../console-api.js';
import type { Change } from './apply/changes.js';
import type { DecisionBody, Finding, FindingStatus, KnowledgeItem } from './contract.js';

/** `POST /findings/:id/decision`: the file changes for this Mac; Harbor's side is already made. */
export interface DecisionAnswer {
  readonly changes: Change[];
}

/** `POST /findings/:id/applied`: `historyId` is null when the write failed and nothing was recorded. */
export interface AppliedAnswer {
  readonly status: FindingStatus;
  readonly historyId: string | null;
}

/** One change Harbor made, with what undoes it (the backend's `HistoryEntry`). */
export interface HistoryEntry {
  readonly id: string;
  readonly at: string;
  readonly findingId: string | null;
  readonly summary: string;
  readonly changes: Change[];
  /** File changes that reverse `changes`, in order. Harbor-side changes are undone by the server. */
  readonly undo: Change[];
  readonly undoneAt: string | null;
}

/** The Harbor app on this machine is older than the knowledge manager. */
export class KnowledgeRoutesMissingError extends Error {
  constructor() {
    super('The Harbor app on this machine is older than this command. Run harbor update, then try again.');
    this.name = 'KnowledgeRoutesMissingError';
  }
}

/** Why the app refused, in its own words, as one line a person can act on. */
export class KnowledgeAppError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeAppError';
  }
}

const base = (s: Session): string => `${s.apiUrl.replace(/\/+$/, '')}/knowledge`;

/**
 * One `/knowledge/*` call with this machine's runner token. A 4xx (other than a
 * refused sign-in) comes back as `KnowledgeAppError` with the app's own words.
 * Exported for the other knowledge commands (items, skills), so every one
 * reads the app's refusals the same way.
 */
export async function knowledgeCall<T>(
  s: Session,
  path: string,
  init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {}
): Promise<T> {
  try {
    return await apiRequest<T>(`${base(s)}${path}`, { ...init, bearer: s.token, timeoutMs: 60_000 });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && path === '/findings?status=open') throw new KnowledgeRoutesMissingError();
    if (err instanceof ApiError && err.kind !== 'unauthorized' && typeof err.status === 'number' && err.status < 500) {
      throw new KnowledgeAppError(err.message);
    }
    throw err;
  }
}

const call = knowledgeCall;

const list = <T>(rows: unknown): T[] => (Array.isArray(rows) ? (rows as T[]) : []);

export async function openFindings(s: Session): Promise<Finding[]> {
  return list<Finding>(await call<unknown>(s, '/findings?status=open'));
}

/** The cards Skip took off the list, for `harbor needs unskip`. */
export async function skippedFindings(s: Session): Promise<Finding[]> {
  return list<Finding>(await call<unknown>(s, '/findings?status=skipped'));
}

/** `POST /findings/:id/skip`: Skip (`true`) or put back (`false`). Nothing else changes, so nothing goes into History. */
export async function setSkipped(s: Session, findingId: string, skipped: boolean): Promise<FindingStatus> {
  const answer = await call<{ status?: FindingStatus } | null>(s, `/findings/${encodeURIComponent(findingId)}/skip`, {
    method: 'POST',
    body: { skipped },
  });
  return answer?.status ?? (skipped ? 'skipped' : 'open');
}

export async function decide(s: Session, findingId: string, body: DecisionBody): Promise<DecisionAnswer> {
  const answer = await call<Partial<DecisionAnswer> | null>(s, `/findings/${encodeURIComponent(findingId)}/decision`, {
    method: 'POST',
    body,
  });
  return { changes: list<Change>(answer?.changes) };
}

export async function reportApplied(
  s: Session,
  findingId: string,
  body: { ok: boolean; error?: string }
): Promise<AppliedAnswer> {
  const answer = await call<Partial<AppliedAnswer> | null>(s, `/findings/${encodeURIComponent(findingId)}/applied`, {
    method: 'POST',
    body,
  });
  return { status: answer?.status ?? 'open', historyId: answer?.historyId ?? null };
}

export async function historyEntries(s: Session): Promise<HistoryEntry[]> {
  return list<HistoryEntry>(await call<unknown>(s, '/history')).filter((row) => typeof row?.id === 'string');
}

/** `POST /history/:id/undo`: the Harbor side is undone; the file changes come back. */
export interface UndoAnswer {
  readonly changes: Change[];
  readonly undoneAt: string;
}

export async function undoEntry(s: Session, historyId: string): Promise<UndoAnswer> {
  return call<UndoAnswer>(s, `/history/${encodeURIComponent(historyId)}/undo`, { method: 'POST' });
}

/** Every rule and memory the last scan found (`GET /items`), to match a finding's evidence to its rules. */
export async function knowledgeItems(s: Session): Promise<KnowledgeItem[]> {
  return list<KnowledgeItem>(await call<unknown>(s, '/items'));
}
