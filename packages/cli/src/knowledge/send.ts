// `harbor knowledge --send`: post the snapshot to the Harbor app on this machine.
//
// The snapshot holds the person's rules, so it goes only to the local app: the
// sign-in must be `edition: 'local'` in `~/.harbor/auth.json`. Same shape as
// `sync-report.ts`: never throws, a 404 means the app predates the route.

import { ApiError, apiRequest } from '../api.js';
import { readAuth } from '../auth/store.js';
import type { KnowledgeSnapshot, SnapshotResponse } from './contract.js';

export type SendSnapshotResult =
  | { readonly kind: 'ok'; readonly findings: number }
  /** No sign-in to the Harbor app on this machine. Nothing was sent. */
  | { readonly kind: 'not-signed-in' }
  /** The app on this machine is older than the knowledge routes. */
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'error'; readonly status: number | 'network'; readonly message: string };

export function snapshotUrl(apiBase: string): string {
  return `${apiBase.replace(/\/+$/, '')}/knowledge/snapshot`;
}

export interface SendSnapshotInput {
  readonly snapshot: KnowledgeSnapshot;
  readonly fetchImpl?: typeof fetch;
}

export async function sendSnapshot(input: SendSnapshotInput): Promise<SendSnapshotResult> {
  const auth = await readAuth().catch(() => null);
  if (auth === null || auth.edition !== 'local') return { kind: 'not-signed-in' };
  try {
    const body = await apiRequest<Partial<SnapshotResponse> | null>(snapshotUrl(auth.apiUrl), {
      method: 'POST',
      bearer: auth.runnerToken,
      body: input.snapshot,
      timeoutMs: 120_000,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
    // `apiRequest` takes the `{ data }` envelope off when there is one.
    return { kind: 'ok', findings: typeof body?.findings === 'number' ? body.findings : 0 };
  } catch (err) {
    if (!(err instanceof ApiError)) {
      return { kind: 'error', status: 'network', message: err instanceof Error ? err.message : String(err) };
    }
    if (err.status === 404) return { kind: 'unsupported' };
    return { kind: 'error', status: err.status ?? 'network', message: err.message };
  }
}
