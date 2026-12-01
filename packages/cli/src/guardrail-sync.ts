// The leg that makes a rule authored in the UI reach a machine.
//
// The page authors and promotes a guardrail; the hook refuses a command. This
// module carries the rule from one to the other by writing a file the hook reads.
//
// The network call is here and never on the PreToolUse path, which would put the
// backend's latency and outages in front of every Bash call. It also means an
// offline laptop keeps enforcing what it last heard.
//
// The rows-to-file projection is `hooks/_guardrail-sync.mjs`, shared with the
// PreToolUse hook's background refresh (`_guardrail-refresh.mjs`). What stays
// here is what only the CLI has: `apiRequest`, the atomic writer and the types.

// @ts-expect-error - a plain `.mjs` with no types, typed by `GuardrailSyncEngine` below.
// `../hooks/`: the package-root `hooks/` build output, from both `src/` and
// `dist/`, as `guardrail-drain.ts` imports `_fire-drain.mjs`. Kept on one line so
// the directive stays on the specifier.
// prettier-ignore
import * as untypedEngine from '../hooks/_guardrail-sync.mjs';

import { ApiError, apiRequest } from './api.js';
import { writeFileAtomic } from './lock.js';
import { normalizeOriginUrl } from './origin.js';
import { harborDir } from './paths.js';
import { join } from 'node:path';

/**
 * What the server calls a COMMAND matcher. Mirrors `commandMatcherSchema` in the backend.
 */
export interface GuardrailMatcher {
  /**
   * The candidate key (`rm-recursive`, `git-reset-hard`), not the row's cuid.
   *
   * This is the join. The hook merges rules onto its built-in list by id,
   * so a server rule carrying a built-in's key overrides that built-in's mode
   * and a server rule carrying a new key arrives as a rule in its own right.
   * Neither case needs the machine to know which is which.
   */
  readonly id: string;
  readonly program: string;
  readonly argv?: readonly string[];
  readonly flags?: readonly string[];
  readonly anyFlags?: readonly string[];
  readonly notFlags?: readonly string[];
  readonly afterToken?: string;
  readonly minPositional?: number;
  readonly targetClass?: readonly string[];
}

/**
 * A file matcher. Mirrors `fileMatcherSchema` in the backend.
 *
 * A separate shape rather than optional fields on the one above, because the two
 * have no field in common except `id` and every predicate is required by exactly one of
 * them. Folding them would make `program` optional, and `program` is the field that
 * decides a command rule matches anything at all.
 */
export interface GuardrailFileMatcher {
  readonly id: string;
  readonly tool?: 'Write' | 'Edit';
  readonly pathGlob?: readonly string[];
  readonly notPathGlob?: readonly string[];
  readonly targetClass?: readonly string[];
}

export interface GuardrailRemedy {
  readonly run: string;
  readonly cwd?: string;
  /** Optional: `remedyOf` defaults it to '' and `reasonFor` omits the line. */
  readonly does?: string;
}

/** One row of `GET /workspaces/:id/context/guardrails/sync`. */
export interface SyncedGuardrail {
  readonly id: string;
  readonly title: string;
  readonly matcher: GuardrailMatcher | GuardrailFileMatcher;
  /**
   * The rungs this machine can act on: block, hold or observe. WARN is not one of
   * them, and `toMachineRules` drops any other mode rather than coercing it.
   * `OBSERVE` must be sent, or an observing rule never fires and never gathers
   * the evidence that promotes it.
   */
  readonly mode: 'BLOCK' | 'HOLD' | 'OBSERVE';
  readonly remedy?: GuardrailRemedy | null;
  /**
   * The Space this rule applies in, or null for every repo. Set only when the
   * request asked for Space rules (`?spaces=1`): a server that ignores the flag
   * may send one anyway, and the hook then finds no repo map to apply it by.
   */
  readonly spaceId?: string | null;
  /** The same, from a server before 0.7.0, when a Space was called a project. */
  readonly projectId?: string | null;
  readonly evidence?: { readonly fires?: number } | null;
}

/** One row of the sync body's `repoSpaces`: a repo this person can reach and its Space. */
export interface RepoSpace {
  readonly originUrl: string;
  readonly spaceId: string;
}

/**
 * A rule in the shape `_guardrail.mjs` reads: the matcher, flattened, wearing a
 * mode and the two things a refusal prints.
 *
 * `why` is the server's `title`, and that is not a rename for tidiness.
 * The hook's first line is what the command DOES, not what the matcher matched,
 * and the form's first field asks the author for exactly that sentence. Any
 * other mapping puts a label where a consequence belongs.
 */
export interface MachineRule {
  readonly id: string;
  readonly program?: string;
  readonly argv?: readonly string[];
  readonly flags?: readonly string[];
  readonly anyFlags?: readonly string[];
  readonly notFlags?: readonly string[];
  readonly afterToken?: string;
  readonly minPositional?: number;
  readonly tool?: 'Write' | 'Edit';
  readonly pathGlob?: readonly string[];
  readonly notPathGlob?: readonly string[];
  readonly targetClass?: readonly string[];
  /**
   * `observe` is a real value here, not a placeholder. A rule at this rung
   * is COUNTED and never spoken, which is the whole of what a machine does with
   * a rule that has not earned its rung yet, and the only way it ever earns it.
   */
  readonly mode: 'block' | 'hold' | 'observe';
  readonly why: string;
  readonly remedy?: GuardrailRemedy;
  readonly seen?: number;
  /** The row this came from, so a fire can be attributed without a lookup. */
  readonly guardrailId: string;
  /**
   * The Space a `spaceRules` entry applies in. Never on an entry in `rules`:
   * a 0.5.11 or older hook reads `rules` alone and has no idea what this field means.
   * A file written before 0.7.0 holds it as `projectId`, and the hook reads either.
   */
  readonly spaceId?: string;
}

/**
 * Where the synced set lands. It is not `guardrails.json`, the local file a
 * person edits to turn a rule off; a sync that rewrote it would silently restore
 * what they turned off. This file is wholly replaced every sync and should not
 * be edited.
 *
 * The hook reads both and applies the local one last, so a person at the machine
 * can override what the workspace sent. That is a coordination rule, not a
 * security boundary: an agent with a shell can write either file.
 */
export function guardrailSyncedPath(dir: string = harborDir()): string {
  return join(dir, 'guardrails.synced.json');
}

function stripTrailingSlash(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

/**
 * `?spaces=1` says this machine can scope a rule to a Space. The server
 * sends a Space's rules, and the repo map they are applied by, only to a client
 * that asks: a 0.5.11 or older CLI drops the Space id and would refuse in every repo. An
 * older server ignores the parameter, and neither route validates its query.
 */
const SPACES_QUERY = '?spaces=1';

export function guardrailSyncUrl(apiBase: string, workspaceId: string): string {
  return (
    `${stripTrailingSlash(apiBase)}/workspaces/${encodeURIComponent(workspaceId)}` +
    `/context/guardrails/sync${SPACES_QUERY}`
  );
}

export type FetchGuardrailsResult =
  | {
      readonly kind: 'ok';
      readonly guardrails: readonly SyncedGuardrail[];
      /** Empty from a server that predates Space rules. */
      readonly repoSpaces: readonly RepoSpace[];
    }
  /** The backend predates this endpoint. Its own arm, and never an empty set. */
  | { readonly kind: 'unsupported' }
  | {
      readonly kind: 'error';
      readonly status: number | 'network';
      readonly message: string;
    };

export interface FetchGuardrailsInput {
  readonly apiBase: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  /** The route to read instead of `guardrailSyncUrl(apiBase, workspaceId)`. */
  readonly url?: string;
  readonly fetchImpl?: typeof fetch;
}


/**
 * The engine's three functions, typed. Every rule about which rows survive, and where
 * a Space's rule is filed, is in `hooks/_guardrail-sync.mjs`.
 */
interface GuardrailSyncEngine {
  repoSpacesOf(value: unknown): RepoSpace[];
  toMachineRules(rows: readonly SyncedGuardrail[]): {
    readonly rules: MachineRule[];
    readonly spaceRules: MachineRule[];
    readonly dropped: number;
  };
  repoSpaceMap(
    rows: readonly RepoSpace[],
    normalize: (raw: string) => string
  ): Record<string, string>;
  syncedFileBody(
    workspaceId: string,
    guardrails: readonly SyncedGuardrail[],
    repoSpaces: readonly RepoSpace[],
    normalize: (raw: string) => string,
    syncedAt: string
  ): {
    readonly body: {
      readonly rules: readonly MachineRule[];
      readonly spaceRules: readonly MachineRule[];
    };
    readonly dropped: number;
  };
}

const engine = untypedEngine as GuardrailSyncEngine;

/**
 * Fetch the enforcing set for this workspace. Never throws: a Harbor fault must
 * never stop the setup that runs it.
 */
export async function fetchGuardrails(
  input: FetchGuardrailsInput
): Promise<FetchGuardrailsResult> {
  const url = input.url ?? guardrailSyncUrl(input.apiBase, input.workspaceId);
  try {
    const body = await apiRequest<{
      data?: readonly SyncedGuardrail[];
      repoSpaces?: unknown;
    }>(url, {
      bearer: input.bearerToken,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
    const data = body?.data;
    if (!Array.isArray(data)) {
      return { kind: 'error', status: 200, message: 'missing data field' };
    }
    return { kind: 'ok', guardrails: data, repoSpaces: engine.repoSpacesOf(body?.repoSpaces) };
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

/**
 * Server rows to machine rules, dropping anything the hook could not use: no
 * matcher id, neither or both predicate families, or a mode this machine cannot
 * act on. A Space's rule goes in `spaceRules`, never in `rules`. The reasons for
 * each are in `hooks/_guardrail-sync.mjs`.
 */
export function toMachineRules(rows: readonly SyncedGuardrail[]): {
  /** Rules for every repo. The only key a 0.5.11 or older hook reads. */
  readonly rules: MachineRule[];
  /** Rules for one Space's repos, each carrying its `spaceId`. */
  readonly spaceRules: MachineRule[];
  readonly dropped: number;
} {
  return engine.toMachineRules(rows);
}

/**
 * `repoSpaces` as the file stores it: origin to Space, keyed by the same
 * normalisation the hook applies to the repo it runs in (`_shared.mjs` ports it,
 * and `parity.test.ts` holds the two together).
 */
export function repoSpaceMap(rows: readonly RepoSpace[]): Record<string, string> {
  return engine.repoSpaceMap(rows, normalizeOriginUrl);
}

export type GuardrailSyncOutcome =
  | {
      readonly kind: 'synced';
      /** How many of them can refuse. */
      readonly armed: number;
      /**
       * How many are only counting. Reported separately so a file of observing
       * rules does not read as "nothing arrived".
       */
      readonly watching: number;
      readonly dropped: number;
      readonly path: string;
    }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'error'; readonly message: string };

export interface GuardrailSyncOptions extends FetchGuardrailsInput {
  /** Test seam so nothing ever writes into the developer's real `~`. */
  readonly dir?: string;
}

/**
 * Fetch the enforcing set and put it on disk.
 *
 * An empty set is written. Unlike for documents, where an empty set authorises a
 * delete, here empty means "this workspace arms nothing", and a demotion can only
 * reach a machine if the empty set lands. This fails toward refusing less.
 *
 * A fetch that did not succeed leaves the last set where it is, so a laptop that
 * cannot reach the backend keeps enforcing what it last heard.
 */
export async function syncGuardrails(
  opts: GuardrailSyncOptions
): Promise<GuardrailSyncOutcome> {
  const fetched = await fetchGuardrails(opts);
  if (fetched.kind === 'unsupported') return { kind: 'unsupported' };
  if (fetched.kind === 'error') return { kind: 'error', message: fetched.message };

  const { body, dropped } = engine.syncedFileBody(
    opts.workspaceId,
    fetched.guardrails,
    fetched.repoSpaces,
    normalizeOriginUrl,
    new Date().toISOString()
  );
  const path = guardrailSyncedPath(opts.dir);
  try {
    await writeFileAtomic(path, `${JSON.stringify(body, null, 2)}\n`);
  } catch (err) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const carried = [...body.rules, ...body.spaceRules];
  return {
    kind: 'synced',
    armed: carried.filter((r) => r.mode !== 'observe').length,
    watching: carried.filter((r) => r.mode === 'observe').length,
    dropped,
    path,
  };
}
