// Carries what this machine's guardrails saw back to the workspace, so a rule
// can be promoted on real fires.
//
// Buckets, never paths: the wire shape is `{candidateKey, mode, program, via,
// targetClass, operandCount, sessionId, firedAt}` plus the repo's origin URL.
// `argv` stays in the local rows only. The queue is a file, and only a
// confirmed 200 deletes it.
//
// The engine is `hooks/_fire-drain.mjs`, run from the Stop hook. This is the
// CLI's typed copy: `isBucket` for `dispute`, and `drainFires` for the tests
// that pin the queue rules.

import { join } from 'node:path';

// @ts-expect-error - a plain `.mjs` with no types, typed by `FireDrainEngine` below.
// `../hooks/`: the package-root `hooks/` build output, from both `src/` and
// `dist/`, as `doctor.ts` imports `_guardrail.mjs`. Kept on one line so the
// directive stays on the specifier.
// prettier-ignore
import * as untypedEngine from '../hooks/_fire-drain.mjs';

import { ApiError, apiRequest } from './api.js';
import { withFileLock } from './lock.js';
import { harborDir } from './paths.js';

/** The target buckets. Same six words the hook and the backend enum use. */
export type Bucket = 'source' | 'home' | 'unknown' | 'other' | 'build' | 'scratch';

/**
 * One row as it goes on the wire. Mirrors `incomingFireSchema`.
 *
 * There is no `argv` and no path-shaped field of any kind, and that is
 * the type doing the work rather than a comment: a future field carrying an
 * operand has to be added here, to the zod schema, and to a column, past a test
 * in each place.
 */
export interface OutgoingFire {
  readonly candidateKey: string;
  readonly mode: 'OBSERVE' | 'HOLD' | 'BLOCK';
  readonly program: string;
  readonly via: string;
  readonly targetClass: Bucket | null;
  readonly operandCount: number;
  /** Absent when the host never named the session. Unattributed, not invalid. */
  readonly sessionId: string | null;
  /** Minted at fire time. Absent on a ledger row written without one. */
  readonly fireId?: string;
  readonly firedAt: string;
  /** Present only when this machine's own rule file put the rule below the synced mode. */
  readonly localMode?: 'OBSERVE' | 'HOLD' | 'BLOCK';
  /** Present only on a call a person let through with `harbor allow-once`: their typed reason. */
  readonly exceptionReason?: string;
  /** The host the hook ran under, when it named itself. */
  readonly agent?: 'claude' | 'codex' | 'cursor' | 'copilot';
  /** `machine.json`'s opaque id, when this machine has one. */
  readonly machineKey?: string;
}

export type GuardrailDrainOutcome =
  /** Nothing was waiting. The common case, and not a failure. */
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'drained';
      readonly sent: number;
      /** Rows the wire could not carry. Counted, never silent. */
      readonly skipped: number;
      /** Rows the API refused outright, so retrying them would never end. */
      readonly rejected: number;
    }
  /** The backend predates the endpoint. Its own arm, and the queue is KEPT. */
  | { readonly kind: 'unsupported'; readonly queued: number }
  | { readonly kind: 'error'; readonly message: string; readonly queued: number };

/** What one batch's answer means for the queue. See `answerForStatus` in the engine. */
type FirePostAnswer =
  | 'sent'
  | 'rejected'
  | {
      readonly kind: 'unsupported' | 'error';
      readonly message: string;
      /** The credential or the workspace was turned away: the engine holds the queue a while. */
      readonly refused?: boolean;
    };

/** The engine's surface, as this file uses it. */
interface FireDrainEngine {
  readonly BUCKETS: readonly Bucket[];
  toOutgoingFire(row: unknown): OutgoingFire | null;
  wireVia(via: string): string;
  groupByOrigin(lines: readonly string[]): {
    readonly batches: Map<string, OutgoingFire[]>;
    readonly skipped: number;
  };
  drainFireQueue(io: {
    readonly firesPath: string;
    readonly sendingPath: string;
    readonly post: (originUrl: string, fires: OutgoingFire[]) => Promise<FirePostAnswer>;
    readonly withLock: <T>(path: string, critical: () => Promise<T>) => Promise<T>;
  }): Promise<GuardrailDrainOutcome>;
}

const engine = untypedEngine as FireDrainEngine;

/** The six buckets the backend's enum accepts, for a request that carries one beside a fire. */
export function isBucket(value: unknown): value is Bucket {
  return typeof value === 'string' && (engine.BUCKETS as readonly string[]).includes(value);
}

/** One local ledger row, projected onto the wire, or `null` if it cannot be. */
export const toOutgoingFire: FireDrainEngine['toOutgoingFire'] = engine.toOutgoingFire;
/** How the command was reached, as the closed vocabulary the wire carries. */
export const wireVia: FireDrainEngine['wireVia'] = engine.wireVia;
/** Rows keyed by the repo they fired in. `''` means no repo could be named. */
export const groupByOrigin: FireDrainEngine['groupByOrigin'] = engine.groupByOrigin;

export interface GuardrailDrainOptions {
  readonly apiBase: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  readonly fetchImpl?: typeof fetch;
  /** Test seam so nothing ever writes into the developer's real `~`. */
  readonly dir?: string;
}

/** The live ledger `recordFire` appends to. */
export function guardrailFiresPath(dir: string = harborDir()): string {
  return join(dir, 'guardrail-fires.jsonl');
}

/**
 * The rotated queue: rows taken from the ledger and not yet acknowledged.
 *
 * Nothing but the engine may delete it. The hook's size backstop is
 * pointed at the live ledger alone, because this file holds the only copy of
 * rows somebody is still waiting to hear about.
 */
export function guardrailSendingPath(dir: string = harborDir()): string {
  return join(dir, 'guardrail-fires.sending.jsonl');
}

function stripTrailingSlash(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

export function guardrailFiresUrl(apiBase: string, workspaceId: string): string {
  return (
    `${stripTrailingSlash(apiBase)}/workspaces/${encodeURIComponent(workspaceId)}` +
    `/context/guardrails/fires`
  );
}

/**
 * One batch through `apiRequest`, answered in the engine's three words.
 *
 * The split is `api.ts`'s `classify`, read off the `ApiError` kind: `not_found`
 * keeps the queue as `unsupported`, `shape` (any other 4xx, or an answer we could
 * not believe) drops the batch and counts it, and everything else keeps it.
 */
function postWith(
  opts: GuardrailDrainOptions
): (origin: string, fires: OutgoingFire[]) => Promise<FirePostAnswer> {
  const url = guardrailFiresUrl(opts.apiBase, opts.workspaceId);
  return async (origin: string, fires: OutgoingFire[]): Promise<FirePostAnswer> => {
    try {
      await apiRequest(url, {
        method: 'POST',
        bearer: opts.bearerToken,
        body: {
          ...(origin === '' ? {} : { originUrl: origin }),
          fires,
        },
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      return 'sent';
    } catch (err) {
      if (!(err instanceof ApiError)) {
        return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
      }
      if (err.kind === 'not_found') return { kind: 'unsupported', message: err.message };
      if (err.kind === 'shape') return 'rejected';
      const refused =
        err.kind === 'unauthorized' || err.kind === 'forbidden' || err.kind === 'payment_required';
      return { kind: 'error', message: err.message, ...(refused ? { refused: true } : {}) };
    }
  };
}

/**
 * Carry this machine's observations to the workspace. Never throws.
 *
 * The queue rules (send a leftover queue first, rotate only onto a free path,
 * delete only what the server acknowledged) are `drainFireQueue`'s.
 */
export async function drainFires(
  opts: GuardrailDrainOptions
): Promise<GuardrailDrainOutcome> {
  const dir = opts.dir;
  return engine.drainFireQueue({
    firesPath: dir === undefined ? guardrailFiresPath() : guardrailFiresPath(dir),
    sendingPath: dir === undefined ? guardrailSendingPath() : guardrailSendingPath(dir),
    post: postWith(opts),
    // Renewed, as the hook's caller is: the section waits on the network per batch.
    withLock: (path, critical) => withFileLock(path, critical, { renewMs: 2_000 }),
  });
}
