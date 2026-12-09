// The local app's address and the few API calls the main process makes.
//
// The address comes from the same place the CLI takes it: the HARBOR_* overrides,
// else this machine's saved sign-in, else http://localhost:4100. The API calls
// use the CLI's saved runner token, so the app needs no sign-in of its own.

import { readAuth, isExpired } from '../../cli/src/auth/store.js';
import { isLoopbackUrl, resolveEndpointsWithSaved } from '../../cli/src/endpoints.js';
import type { Change, Finding, WaitingEditsResponse } from '../../cli/src/knowledge/contract.js';
import { localAppAnswers } from '../../cli/src/local-app-ready.js';

export { localAppAnswers };

/** One History row, as far as undo reads it (contract section 7, `HistoryEntry`). */
export interface HistoryRow {
  id: string;
  changes: Change[];
  undo: Change[];
  undoneAt: string | null;
}

export class NotLocalError extends Error {
  constructor(webUrl: string) {
    super(
      `This computer points Harbor at ${webUrl}, which is not this machine. The app works with the local edition only: run harbor local in your terminal.`
    );
    this.name = 'NotLocalError';
  }
}

/**
 * The local app's origin, such as `http://localhost:4100`. Taken from the API
 * address: the local app serves the API and the page on one port, and an
 * older sign-in saved only `apiUrl`.
 */
export async function appOrigin(env: NodeJS.ProcessEnv = process.env): Promise<{ origin: string; apiUrl: string }> {
  const endpoints = resolveEndpointsWithSaved(await readAuth(), env);
  if (!isLoopbackUrl(endpoints.apiUrl)) throw new NotLocalError(endpoints.apiUrl);
  return { origin: new URL(endpoints.apiUrl).origin, apiUrl: endpoints.apiUrl };
}

/** GET a JSON route with the saved runner token, or null when it cannot be read. */
async function apiGet<T>(apiUrl: string, path: string, fetchImpl: typeof fetch): Promise<T | null> {
  const auth = await readAuth();
  if (auth === null || auth.apiUrl !== apiUrl || isExpired(auth.runnerToken)) return null;
  try {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      headers: { authorization: `Bearer ${auth.runnerToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** How many findings wait for the person, or null when it cannot be known right now. */
export async function needsYouCount(apiUrl: string, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  const findings = await apiGet<Finding[]>(apiUrl, '/knowledge/findings?status=open', fetchImpl);
  return Array.isArray(findings) ? findings.length : null;
}

/** One History entry by id, or null. */
export async function historyRow(apiUrl: string, id: string, fetchImpl: typeof fetch = fetch): Promise<HistoryRow | null> {
  const rows = await apiGet<HistoryRow[]>(apiUrl, '/knowledge/history', fetchImpl);
  return Array.isArray(rows) ? (rows.find((row) => row.id === id) ?? null) : null;
}

/** The writes Harbor still waits to hear about, or null when they cannot be read. */
export function waitingEdits(apiUrl: string, fetchImpl: typeof fetch = fetch): Promise<WaitingEditsResponse | null> {
  return apiGet<WaitingEditsResponse>(apiUrl, '/knowledge/items/edits/waiting', fetchImpl);
}

/** Tell Harbor a waiting write is on disk in full. True when Harbor took it. */
export async function reportWritten(apiUrl: string, editId: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const auth = await readAuth();
  if (auth === null || auth.apiUrl !== apiUrl || isExpired(auth.runnerToken)) return false;
  try {
    const res = await fetchImpl(`${apiUrl}/knowledge/items/edits/${encodeURIComponent(editId)}/applied`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.runnerToken}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ok: true }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** What `POST /knowledge/findings/:id/applied` answers: the card's status and its History entry. */
export interface FindingApplied {
  readonly status: string;
  readonly historyId: string | null;
}

/** The `/applied` body: whether the files were written, and why not. */
export interface AppliedReport {
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Tell Harbor how a To fix choice's file writes went, from the app itself, so
 * the History entry (and its Undo) never depends on the page staying open.
 * Null when Harbor could not be told; the caller keeps its journal entry.
 */
export async function reportFindingApplied(
  apiUrl: string,
  findingId: string,
  report: AppliedReport,
  fetchImpl: typeof fetch = fetch
): Promise<FindingApplied | null> {
  const auth = await readAuth();
  if (auth === null || auth.apiUrl !== apiUrl || isExpired(auth.runnerToken)) return null;
  try {
    const res = await fetchImpl(`${apiUrl}/knowledge/findings/${encodeURIComponent(findingId)}/applied`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.runnerToken}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Partial<FindingApplied>;
    if (typeof body.status !== 'string') return null;
    return { status: body.status, historyId: typeof body.historyId === 'string' ? body.historyId : null };
  } catch {
    return null;
  }
}
