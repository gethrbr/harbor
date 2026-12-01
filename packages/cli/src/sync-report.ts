// The machine receipt: which machine this is, and which harborloop it runs.
//
// The receipt carries the machine facts and an empty file list, and `daily.ts`
// posts it once a day.
//
// Its reader is /guardrails, which warns about machines whose CLI is too old to
// refuse anything (`GET /context/machines`). This receipt is the only thing that
// tells the server a machine's `cliVersion` and when it was last seen.
//
// `files: []` is required by the server's schema.

import { ApiError, apiRequest } from './api.js';
import { readMachineFacts } from './machine.js';

export interface SyncReport {
  readonly machineId: string;
  readonly hostname: string;
  readonly os: string;
  readonly osVersion: string;
  readonly cliVersion: string;
  readonly files: readonly never[];
}

export type PostSyncReportResult =
  | { readonly kind: 'ok'; readonly machines: number }
  /** The backend predates this endpoint. Nothing is wrong; nothing is recorded. */
  | { readonly kind: 'unsupported' }
  | {
      readonly kind: 'error';
      readonly status: number | 'network';
      readonly message: string;
    };

export interface PostSyncReportInput {
  readonly apiBase: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  readonly report: SyncReport;
  readonly fetchImpl?: typeof fetch;
}

function stripTrailingSlash(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

export function syncReportUrl(apiBase: string, workspaceId: string): string {
  return (
    `${stripTrailingSlash(apiBase)}/workspaces/${encodeURIComponent(workspaceId)}` +
    `/context/sync-report`
  );
}

/** This machine's facts, as the receipt sends them. */
export async function buildSyncReport(): Promise<SyncReport> {
  const facts = await readMachineFacts();
  return {
    machineId: facts.id,
    hostname: facts.hostname,
    os: facts.os,
    osVersion: facts.osVersion,
    cliVersion: facts.cliVersion,
    files: [],
  };
}

/** POST it. Never throws: a receipt that did not land is one day of a stale `lastSeenAt`. */
export async function postSyncReport(
  input: PostSyncReportInput
): Promise<PostSyncReportResult> {
  const url = syncReportUrl(input.apiBase, input.workspaceId);
  try {
    const body = await apiRequest<{ data?: { machines?: number } }>(url, {
      method: 'POST',
      bearer: input.bearerToken,
      body: input.report,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
    return { kind: 'ok', machines: body?.data?.machines ?? 1 };
  } catch (err) {
    if (!(err instanceof ApiError)) {
      return {
        kind: 'error',
        status: 'network',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (err.status === 404) return { kind: 'unsupported' };
    return { kind: 'error', status: err.status ?? 'network', message: err.message };
  }
}
