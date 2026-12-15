// The backend calls this CLI makes. Thin on purpose: the only cleverness is in
// how failures are classified, because `doctor` turns a failure into a sentence
// and cannot do that if the transport collapses every problem into "request
// failed". Responses are not uniformly `{ success, data }` enveloped: see
// `unwrap` below.

import { printable } from './printable.js';
import { signedInToLocalApp } from './one-person.js';

export type ApiFailureKind =
  | 'unauthorized' // 401: token dead or wrong audience
  | 'forbidden' // 403: authenticated, not in the workspace
  | 'payment_required' // 402: the server refused the workspace
  | 'not_found'
  | 'rate_limited'
  | 'server' // 5xx
  | 'network' // never reached the server
  | 'shape'; // reached it, could not believe the answer

/**
 * What a refused connection says. When this machine is signed in to a local app and the address
 * is on this machine, the likely cause is that the app is stopped, so say that and how to start it.
 */
function unreachable(url: string, cause: string): string {
  let loopback = false;
  try {
    loopback = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    loopback = false;
  }
  if (loopback && signedInToLocalApp()) {
    return `The Harbor app on this machine is not answering at ${new URL(url).origin}. Start it with harbor local, then try again. (${cause})`;
  }
  return `Could not reach ${url}: ${cause}`;
}

export class ApiError extends Error {
  constructor(
    readonly kind: ApiFailureKind,
    message: string,
    readonly status: number | null = null,
    /**
     * The parsed error body, when there was one.
     *
     * A message is enough to print; a caller that branches on the cause reads
     * the body's fields instead.
     */
    readonly body: unknown = null
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function classify(status: number): ApiFailureKind {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  // 402 is the server refusing the workspace, and it is the one status here
  // someone can actually fix, so it gets its own kind rather than `shape`.
  if (status === 402) return 'payment_required';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'shape';
}

export interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly bearer?: string | null;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** Gives up early when the caller stops waiting (a `harbor thread` that drew without it). */
  readonly signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * One request. Returns the parsed body; throws `ApiError` on anything else.
 *
 * The timeout is an `AbortController` rather than a `fetch` option because Node
 * 18's fetch has no timeout of its own, and a CLI that hangs forever on a
 * half-open socket is worse than one that fails.
 */
export async function apiRequest<T>(
  url: string,
  opts: RequestOptions = {}
): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const giveUp = (): void => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  opts.signal?.addEventListener('abort', giveUp, { once: true });
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: opts.method ?? 'GET',
      headers: {
        ...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(opts.bearer ? { Authorization: `Bearer ${opts.bearer}` } : {}),
        // This CLI reads the fact kind under its current name (`FACT`).
        'x-harbor-wire': 'fact',
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: controller.signal,
    });
  } catch (err) {
    // Our own timer, not the network. The request may well have arrived and
    // still be running, so the `TIMEOUT` code lets a caller say that instead of
    // "could not reach".
    // The caller stopped waiting: no timeout to report, only that it was dropped.
    if (opts.signal?.aborted) {
      throw new ApiError('network', `${url}: the caller stopped waiting`, null, { code: 'ABORTED' });
    }
    if (controller.signal.aborted) {
      throw new ApiError(
        'network',
        `${url} did not answer within ${Math.ceil(timeoutMs / 1000)} s`,
        null,
        { code: 'TIMEOUT' }
      );
    }
    throw new ApiError('network', unreachable(url, (err as Error).message));
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', giveUp);
  }

  const text = await response.text().catch(() => '');
  if (!response.ok) {
    // The server's own words become the message every command prints, so they are
    // cleaned of escape codes here, once. `body` keeps them raw for branching.
    // The Retry-After line is built from a number, so it carries no words of theirs.
    const detail = printable(extractError(text) ?? `${response.status} from ${url}`);
    throw new ApiError(
      classify(response.status),
      response.status === 429 ? `${detail}${describeRetryAfter(response.headers)}` : detail,
      response.status,
      parseJsonOrNull(text)
    );
  }
  if (text.trim() === '') return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError('shape', `Non-JSON response from ${url}`, response.status);
  }
}

/**
 * Turn a 429's headers into " - try again in about 12 minutes.".
 *
 * The login limiter is tight (5 requests per 15 minutes per IP) and one
 * sign-in spends two of them, so the third attempt is refused with no "later"
 * attached.
 *
 * The window is read, never guessed: `RateLimit-Reset` (delta-seconds) and
 * `Retry-After` come from the 429 itself. If neither is present this says
 * nothing rather than invent a number.
 */
export function describeRetryAfter(headers: Headers, now: number = Date.now()): string {
  const seconds = retryAfterSeconds(headers, now);
  if (seconds === null || seconds <= 0) return '';
  const minutes = Math.ceil(seconds / 60);
  const wait = minutes <= 1 ? 'about a minute' : `about ${minutes} minutes`;
  return `: try again in ${wait}.`;
}

function retryAfterSeconds(headers: Headers, now: number): number | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null && retryAfter.trim() !== '') {
    const asSeconds = Number(retryAfter);
    if (Number.isFinite(asSeconds)) return asSeconds;
    // RFC 9110 allows an HTTP-date instead of a delta.
    const asDate = Date.parse(retryAfter);
    if (!Number.isNaN(asDate)) return (asDate - now) / 1000;
  }
  const reset = headers.get('ratelimit-reset');
  if (reset !== null && reset.trim() !== '') {
    const asSeconds = Number(reset);
    if (Number.isFinite(asSeconds)) return asSeconds;
  }
  return null;
}

/**
 * The one useful line out of an error body.
 *
 * The backend's `validateSchema` puts the field name and reason in
 * `details.errors[]`; `message` is always "Validation failed", so the line
 * is built from the details when there are any.
 */
/** The body as JSON, or null. A non-JSON error body is not itself an error. */
function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function extractError(text: string): string | null {
  try {
    const body = JSON.parse(text) as {
      error?: unknown;
      message?: unknown;
      details?: { errors?: unknown };
    };
    const headline =
      typeof body.error === 'string'
        ? body.error
        : typeof body.message === 'string'
          ? body.message
          : null;
    const fields = fieldErrors(body.details?.errors);
    if (headline !== null && fields !== null) return `${headline}: ${fields}`;
    return headline ?? fields;
  } catch {
    /* fall through - a non-JSON error body is not an error in itself */
  }
  return null;
}

/** `[{field, message}]` → `"provider - invalid enum value; days - expected number"`. */
function fieldErrors(errors: unknown): string | null {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const parts = errors.flatMap((entry) => {
    if (entry === null || typeof entry !== 'object') return [];
    const { field, message } = entry as Record<string, unknown>;
    if (typeof message !== 'string' || message === '') return [];
    return [typeof field === 'string' && field !== '' ? `${field}: ${message}` : message];
  });
  return parts.length === 0 ? null : parts.join('; ');
}

/**
 * Unwrap the backend's `{ success, data }` envelope - when there is one.
 *
 * The backend has two conventions: enveloped (`res.json({ success: true,
 * data })`) and bare (`res.status(200).json(workspaces)`, no envelope). This
 * accepts either, and every caller re-validates the result's own shape
 * (`Array.isArray`, `typeof x.id === 'string'`), which keeps the tolerance from
 * turning into credulity. A body that is neither an object nor an array is
 * still a failure worth naming.
 */
export function unwrap<T>(body: unknown, what: string): T {
  if (body !== null && typeof body === 'object' && !Array.isArray(body) && 'data' in body) {
    return (body as { data: T }).data;
  }
  if (Array.isArray(body) || (body !== null && typeof body === 'object')) {
    return body as T;
  }
  throw new ApiError('shape', `Unexpected ${what} response shape`);
}

// ─── Auth ──────────────────────────────────────────────────────────────

/** Rotate a still-valid runner JWT for a fresh one. */
export async function refreshRunnerToken(
  apiUrl: string,
  runnerToken: string,
  fetchImpl?: typeof fetch
): Promise<string> {
  const body = await apiRequest<{ token?: unknown }>(
    `${apiUrl}/auth/runner-token/refresh`,
    { method: 'POST', bearer: runnerToken, fetchImpl }
  );
  if (typeof body?.token !== 'string' || body.token === '') {
    throw new ApiError('shape', 'Refresh returned no token');
  }
  return body.token;
}

// ─── Workspaces ────────────────────────────────────────────────────────

export interface Workspace {
  readonly id: string;
  readonly name: string;
}

export async function listWorkspaces(
  apiUrl: string,
  runnerToken: string,
  fetchImpl?: typeof fetch
): Promise<Workspace[]> {
  const body = await apiRequest<unknown>(`${apiUrl}/workspaces`, {
    bearer: runnerToken,
    fetchImpl,
  });
  const rows = unwrap<unknown>(body, 'workspaces');
  if (!Array.isArray(rows)) throw new ApiError('shape', 'Workspaces is not a list');
  return rows.flatMap((row) => {
    if (row === null || typeof row !== 'object') return [];
    const obj = row as Record<string, unknown>;
    // An access row nests the workspace; a workspace row is the workspace.
    const ws = (obj.workspace ?? obj) as Record<string, unknown>;
    if (typeof ws.id !== 'string') return [];
    return [{ id: ws.id, name: typeof ws.name === 'string' ? ws.name : ws.id }];
  });
}

// ─── MCP token ─────────────────────────────────────────────────────────

export interface MintedToken {
  readonly token: string;
  readonly expiresIn: string;
  readonly connectionId: string;
}

/**
 * Mint the workspace-scoped `type:'mcp'` bearer the agent config carries.
 *
 * `provider` is the label the backend dedupes connections on, so each agent
 * gets its own connection row and a provider-scoped revoke can tell them apart.
 * It is a closed enum (`generateTokenSchema` in
 * `lib/validations/mcp-setup.validation.ts` accepts `claude_code | cursor |
 * codex | other`), and it is required so the compiler forces every caller to
 * choose. `providers/detect.ts`'s `MINT_PROVIDER` holds each agent's answer as
 * a `Record<AgentId, ...>`, so a new agent cannot be added without one.
 */
export async function mintMcpToken(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  provider: string,
  fetchImpl?: typeof fetch
): Promise<MintedToken> {
  const mint = (label: string): Promise<unknown> =>
    apiRequest<unknown>(`${apiUrl}/workspaces/${workspaceId}/context/setup/token`, {
      method: 'POST',
      body: { provider: label },
      bearer: runnerToken,
      fetchImpl,
    });
  let body: unknown;
  try {
    body = await mint(provider);
  } catch (err) {
    // `harbor update` runs the new CLI's `init` while the older server is still
    // running (the server moves to the new version only when `harbor local` next
    // starts it). An older server does not know a newly added agent's label and
    // answers 400 on `provider`; 'other' is in every version's enum, and the label
    // only names the connection row, so the agent still gets a working bearer.
    if (!(err instanceof ApiError) || err.status !== 400 || provider === 'other' || !/provider/i.test(err.message)) throw err;
    body = await mint('other');
  }
  const data = unwrap<Record<string, unknown>>(body, 'mint');
  if (typeof data.token !== 'string') throw new ApiError('shape', 'Mint returned no token');
  return {
    token: data.token,
    expiresIn: typeof data.expiresIn === 'string' ? data.expiresIn : 'unknown',
    connectionId: typeof data.connectionId === 'string' ? data.connectionId : '',
  };
}

// ─── Revocation ───────────────────────────────────────────────────

/** `logout` must not hang on a server that is down; it deletes locally either way. */
const REVOKE_TIMEOUT_MS = 5_000;

/**
 * Cancel this sign-in on the server. The runner token is its own proof
 * (`POST /auth/runner-token/revoke` blacklists the Bearer's jti), so there is
 * no body.
 */
export async function revokeRunnerToken(
  apiUrl: string,
  runnerToken: string,
  fetchImpl?: typeof fetch
): Promise<void> {
  await apiRequest<unknown>(`${apiUrl}/auth/runner-token/revoke`, {
    method: 'POST',
    bearer: runnerToken,
    timeoutMs: REVOKE_TIMEOUT_MS,
    fetchImpl,
  });
}

/** The server's answer for one MCP key. `reason` says why it was not cancelled. */
export interface McpKeyRevocation {
  readonly revoked: boolean;
  /**
   * `already-revoked` or `untracked` (no record to cancel), or another the server names. Null from a server too old to say.
   */
  readonly reason: string | null;
}

/**
 * Cancel one agent's MCP key on the server: the key revokes itself
 * (`DELETE /mcp-proxy/setup/token`).
 */
export async function revokeMcpKey(
  apiUrl: string,
  key: string,
  fetchImpl?: typeof fetch
): Promise<McpKeyRevocation> {
  const body = await apiRequest<unknown>(`${apiUrl}/mcp-proxy/setup/token`, {
    method: 'DELETE',
    bearer: key,
    timeoutMs: REVOKE_TIMEOUT_MS,
    fetchImpl,
  });
  const data = unwrap<Record<string, unknown>>(body, 'revoke');
  return {
    revoked: data.revoked === true,
    reason: typeof data.reason === 'string' ? data.reason : null,
  };
}

// ─── Repo bindings ─────────────────────────────────────────────────────

export interface RepoBinding {
  readonly id: string;
  readonly originUrl: string;
  readonly displayName: string | null;
  readonly spaceId: string | null;
  readonly spaceName: string | null;
  /**
   * The rules files this binding already sent to review. `init` asks before it
   * sends, and a file sent before is not worth a question. Absent from a server
   * that predates the column, which only costs the question: the server still
   * answers `already_imported`.
   */
  readonly rulesImportedPaths?: readonly string[];
}

/**
 * A row's Space id. A Space was called a project until 0.7.0, and a server from
 * before then answers `projectId` (and `project`) only, so the old name is read
 * when the new one is missing.
 */
export function readSpaceId(row: Readonly<Record<string, unknown>>): string | null {
  const id = row.spaceId ?? row.projectId;
  return typeof id === 'string' ? id : null;
}

function toBinding(row: unknown): RepoBinding[] {
  if (row === null || typeof row !== 'object') return [];
  const obj = row as Record<string, unknown>;
  if (typeof obj.originUrl !== 'string') return [];
  const space = (obj.space ?? obj.project) as Record<string, unknown> | null | undefined;
  const imported = obj.rulesImportedPaths;
  return [
    {
      id: typeof obj.id === 'string' ? obj.id : '',
      originUrl: obj.originUrl,
      displayName: typeof obj.displayName === 'string' ? obj.displayName : null,
      spaceId: readSpaceId(obj),
      spaceName: space && typeof space.name === 'string' ? space.name : null,
      ...(Array.isArray(imported)
        ? { rulesImportedPaths: imported.filter((p): p is string => typeof p === 'string') }
        : {}),
    },
  ];
}

export async function listRepoBindings(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  fetchImpl?: typeof fetch
): Promise<RepoBinding[]> {
  const body = await apiRequest<unknown>(
    `${apiUrl}/workspaces/${workspaceId}/context/repo-bindings`,
    { bearer: runnerToken, fetchImpl }
  );
  const rows = unwrap<unknown>(body, 'repo-bindings');
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(toBinding);
}

export async function createRepoBinding(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  input: { originUrl: string; displayName?: string; spaceId?: string | null },
  fetchImpl?: typeof fetch
): Promise<RepoBinding> {
  const body = await apiRequest<unknown>(
    `${apiUrl}/workspaces/${workspaceId}/context/repo-bindings`,
    { method: 'POST', body: input, bearer: runnerToken, fetchImpl }
  );
  const data = unwrap<unknown>(body, 'repo-binding');
  const parsed = toBinding(data);
  if (parsed.length === 0) throw new ApiError('shape', 'Binding response had no originUrl');
  return parsed[0]!;
}

/**
 * Move a bound repo to another Space (`PUT /repo-bindings/:id`).
 *
 * Moving is not creating, and the server treats them differently on purpose:
 * anyone in the workspace may bind a new repo, but re-pointing one changes what every person
 * in it recalls, so it asks for `repo.bind` on the binding's scope and answers 403
 * without it. The caller turns that 403 into the sentence a person can act on.
 */
export async function updateRepoBinding(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  bindingId: string,
  input: { spaceId: string | null },
  fetchImpl?: typeof fetch
): Promise<RepoBinding> {
  const body = await apiRequest<unknown>(
    `${apiUrl}/workspaces/${workspaceId}/context/repo-bindings/${encodeURIComponent(bindingId)}`,
    { method: 'PUT', body: input, bearer: runnerToken, fetchImpl }
  );
  const data = unwrap<unknown>(body, 'repo-binding');
  const parsed = toBinding(data);
  if (parsed.length === 0) throw new ApiError('shape', 'Binding response had no originUrl');
  return parsed[0]!;
}


// ─── Spaces ────────────────────────────────────────────────────────────

export interface Space {
  readonly id: string;
  readonly name: string;
}

export async function listSpaces(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  fetchImpl?: typeof fetch
): Promise<Space[]> {
  const body = await apiRequest<unknown>(
    `${apiUrl}/workspaces/${workspaceId}/spaces`,
    { bearer: runnerToken, fetchImpl }
  );
  const rows = unwrap<unknown>(body, 'spaces');
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (row === null || typeof row !== 'object') return [];
    const obj = row as Record<string, unknown>;
    if (typeof obj.id !== 'string') return [];
    return [{ id: obj.id, name: typeof obj.name === 'string' ? obj.name : obj.id }];
  });
}

/**
 * Make a Space (`POST /workspaces/:id/spaces`). The server asks for
 * `space.manage`, and answers 403 without it.
 */
export async function createSpace(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  name: string,
  fetchImpl?: typeof fetch
): Promise<Space> {
  const body = await apiRequest<unknown>(`${apiUrl}/workspaces/${workspaceId}/spaces`, {
    method: 'POST',
    body: { name },
    bearer: runnerToken,
    fetchImpl,
  });
  const row = unwrap<Record<string, unknown>>(body, 'space');
  if (typeof row.id !== 'string') throw new ApiError('shape', 'The new Space came back with no id');
  return { id: row.id, name: typeof row.name === 'string' ? row.name : name };
}

// ─── The repo's rules, once ────────────────────

/** What the server did with one file `init` sent. */
export type RulesFileOutcome =
  | {
      readonly path: string;
      readonly status: 'imported';
      readonly proposed: number;
      /** Live at once (the local edition). 0 from a server older than the field. */
      readonly added: number;
      readonly alreadyKnown: number;
      readonly dismissedBefore: number;
      readonly failed: number;
      /**
       * Rules past the server's per-file ceiling, which it did not read, and
       * how many it read before them. Both 0 when the whole file was read, or
       * from a server older than the fields.
       */
      readonly rulesRead?: number;
      readonly rulesNotRead?: number;
    }
  | { readonly path: string; readonly status: 'already_imported' | 'not_a_rules_file' };

export interface RulesImport {
  readonly files: readonly RulesFileOutcome[];
}

/**
 * The model reads each section twice, four sections at a time, and files the
 * rules four at a time, so a large `CLAUDE.md` takes tens of seconds. Longer
 * than the default, never unbounded. A wait that runs out is not "not sent":
 * the server keeps going, see `sendRepoRules`.
 */
const RULES_IMPORT_TIMEOUT_MS = 120_000;

function toRulesFileOutcome(row: unknown): RulesFileOutcome[] {
  if (row === null || typeof row !== 'object') return [];
  const obj = row as Record<string, unknown>;
  if (typeof obj.path !== 'string') return [];
  if (obj.status === 'already_imported' || obj.status === 'not_a_rules_file') {
    return [{ path: obj.path, status: obj.status }];
  }
  if (obj.status !== 'imported') return [];
  const n = (key: string): number => (typeof obj[key] === 'number' ? (obj[key] as number) : 0);
  return [
    {
      path: obj.path,
      status: 'imported',
      proposed: n('proposed'),
      added: n('added'),
      alreadyKnown: n('alreadyKnown'),
      dismissedBefore: n('dismissedBefore'),
      failed: n('failed'),
      rulesRead: n('rulesRead'),
      rulesNotRead: n('rulesNotRead'),
    },
  ];
}

/**
 * Send the repo's agent-rules files to review, once. The server files each rule
 * as a proposal held for a person and remembers the file, so a second call for
 * the same binding and path reads nothing. A binding with no Space answers 409
 * `NO_SPACE`, carried on the thrown `ApiError`'s body.
 */
export async function importRepoRules(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  bindingId: string,
  files: readonly { path: string; content: string }[],
  fetchImpl?: typeof fetch
): Promise<RulesImport> {
  const body = await apiRequest<unknown>(
    `${apiUrl}/workspaces/${workspaceId}/context/repo-bindings/${bindingId}/import-rules`,
    {
      method: 'POST',
      body: { files },
      bearer: runnerToken,
      fetchImpl,
      timeoutMs: RULES_IMPORT_TIMEOUT_MS,
    }
  );
  const data = unwrap<Record<string, unknown>>(body, 'import-rules');
  const outcomes = Array.isArray(data.files) ? data.files.flatMap(toRulesFileOutcome) : [];
  return { files: outcomes };
}

// ─── The loop numbers ──────────────────────────────────────────────────

export interface LoopMetrics {
  readonly windowDays: number;
  /** Null when the numbers are workspace-wide rather than scoped to this repo. */
  readonly spaceId: string | null;
  readonly recall: { sessions: number; served: number };
  readonly fit: { servedAtoms: number; citedAtoms: number; avgBundle: number | null };
  /** `recalls` is every recall in the window, keyed or not - WK's denominator. */
  readonly attribution: { recalls: number; keyed: number };
  readonly contributed: { total: number; approved: number; pending: number };
  /**
   * The corpus. Added and retired over the window,
   * live atoms right now, and why they moved.
   *
   * Optional on the wire, on purpose: a CLI upgraded ahead of the backend gets
   * `undefined` here and prints *not measured* rather than a fabricated `0`.
   * Always workspace-wide, even when `spaceId` narrows everything else -
   * standing rules live in the workspace manifest.
   */
  readonly corpus?: {
    admitted: number;
    retired: number;
    liveAtoms: number;
    retiredByCause?: { cause: string; count: number }[];
    ledgerEmpty: boolean;
  };
  /**
   * Which surface the window's recalls arrived on, grouped server-side by
   * `surfaceTransport` rather than by a string test here. The raw `surface`
   * column mixes constants and client-chosen names, so grouping it client-side
   * would grow with every new client.
   *
   * Optional on the wire like `corpus` and `spend`: a CLI ahead of its backend
   * prints "not measured" rather than a fabricated row.
   */
  readonly byTransport?: {
    transport: string;
    label: string;
    recalls: number;
    keyed: number;
    /** The client labels folded into this row - the CLI's two arms, say. */
    clients: string[];
  }[];
  /** `writeSpendCents` is cents and `writeSpendUsd` is dollars: never print the cents with a `$`. */
  readonly spend?: {
    writeSpendCents: number;
    writeSpendUsd: number;
    spendRows: number;
    /** Rows with real tokens and no recorded price - `$0.00` is then a floor. */
    unpricedRows: number;
    /** DISTINCT atoms cited, not the occurrence sum in `fit`. */
    citedAtoms: number;
    /** Null means *not measured*: never render it as `$0.00`. */
    costPerCitedAtomUsd: number | null;
  };
  /**
   * TEAM_WEEK_ONE #1: the repo's Space, when the asker is not in it: recall
   * here serves them workspace items only. Absent for a reader, and from a
   * backend older than the field.
   */
  readonly notInSpace?: string;
}

/** A field that must be a finite number, or the whole answer is unreadable. */
function requireNumber(
  source: Record<string, unknown>,
  block: string,
  field: string
): number {
  const value = source[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApiError('shape', `loop-metrics: ${block}.${field} is ${describeType(value)}`);
  }
  return value;
}

function requireBlock(
  data: Record<string, unknown>,
  name: string
): Record<string, unknown> {
  const block = data[name];
  if (block === null || typeof block !== 'object' || Array.isArray(block)) {
    throw new ApiError('shape', `loop-metrics: ${name} is ${describeType(block)}`);
  }
  return block as Record<string, unknown>;
}

function describeType(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  return Array.isArray(value) ? 'a list' : `a ${typeof value}`;
}

/** An optional block: absent OR unreadable both mean *not measured*. */
function optionalNumber(source: Record<string, unknown>, field: string): number | null {
  const value = source[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Believe the wire only as far as it can be read.
 *
 * The four required blocks `doctor` reads (`recall`, `fit`, `attribution`,
 * `contributed`) are checked, not cast: a missing block or renamed field would
 * otherwise crash `doctor` with a bare TypeError or print `NaN` as a result.
 * Failures throw `ApiError('shape')` so `doctor` can name a version skew.
 * `corpus` and `spend` stay tolerant: they are optional on the wire, so a CLI
 * ahead of its backend prints "not measured" rather than a fabricated `0`.
 */
export function parseLoopMetrics(data: unknown): LoopMetrics {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new ApiError('shape', `loop-metrics: response is ${describeType(data)}`);
  }
  const root = data as Record<string, unknown>;

  const recall = requireBlock(root, 'recall');
  const fit = requireBlock(root, 'fit');
  const attribution = requireBlock(root, 'attribution');
  const contributed = requireBlock(root, 'contributed');

  const notInSpace =
    typeof root.notInSpace === 'string' && root.notInSpace.trim() !== ''
      ? root.notInSpace.trim()
      : null;
  const corpus = readCorpus(root.corpus);
  const spend = readSpend(root.spend);
  const byTransport = readTransports(root.byTransport);

  return {
    windowDays: requireNumber(root, 'loop-metrics', 'windowDays'),
    spaceId: readSpaceId(root),
    recall: {
      sessions: requireNumber(recall, 'recall', 'sessions'),
      served: requireNumber(recall, 'recall', 'served'),
    },
    fit: {
      servedAtoms: requireNumber(fit, 'fit', 'servedAtoms'),
      citedAtoms: requireNumber(fit, 'fit', 'citedAtoms'),
      avgBundle: optionalNumber(fit, 'avgBundle'),
    },
    attribution: {
      recalls: requireNumber(attribution, 'attribution', 'recalls'),
      keyed: requireNumber(attribution, 'attribution', 'keyed'),
    },
    contributed: {
      total: requireNumber(contributed, 'contributed', 'total'),
      approved: requireNumber(contributed, 'contributed', 'approved'),
      pending: requireNumber(contributed, 'contributed', 'pending'),
    },
    ...(corpus ? { corpus } : {}),
    ...(spend ? { spend } : {}),
    ...(byTransport ? { byTransport } : {}),
    ...(notInSpace ? { notInSpace } : {}),
  };
}

/**
 * The surface block. Unreadable, so absent, so `doctor` prints *not measured*.
 *
 * A row missing its numbers drops the whole block, not just that row. A
 * partial list would print a surface split whose parts do not add up to the
 * `Attribution` line two rows above it, and a reader has no way to tell that
 * from a real gap. Same rule `readSpend` applies to its four required numbers.
 */
function readTransports(value: unknown): LoopMetrics['byTransport'] {
  if (!Array.isArray(value)) return undefined;
  const rows: NonNullable<LoopMetrics['byTransport']> = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return undefined;
    }
    const block = entry as Record<string, unknown>;
    const { transport, label } = block;
    // `attribution`, not a flat `recalls` - the wire carries the service's
    // own `LoopTransportSlice` verbatim, and inventing a friendlier shape for
    // this reader is how a CLI comes to parse a payload nobody sends.
    const attribution = block.attribution;
    if (
      typeof transport !== 'string' ||
      typeof label !== 'string' ||
      attribution === null ||
      typeof attribution !== 'object' ||
      Array.isArray(attribution)
    ) {
      return undefined;
    }
    const pair = attribution as Record<string, unknown>;
    const recalls = optionalNumber(pair, 'recalls');
    const keyed = optionalNumber(pair, 'keyed');
    if (recalls === null || keyed === null) return undefined;
    rows.push({
      transport,
      label,
      recalls,
      keyed,
      // Flattened to the names, which is all `doctor` prints. The full client
      // slices stay on the wire for the surfaces that render them.
      clients: Array.isArray(block.clients)
        ? block.clients
            .map((client) =>
              client !== null && typeof client === 'object'
                ? (client as Record<string, unknown>).surface
                : undefined
            )
            .filter((surface): surface is string => typeof surface === 'string')
        : [],
    });
  }
  return rows;
}

/** The corpus block. Unreadable, so absent, so `doctor` prints *not measured*. */
function readCorpus(value: unknown): LoopMetrics['corpus'] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const block = value as Record<string, unknown>;
  const admitted = optionalNumber(block, 'admitted');
  const retired = optionalNumber(block, 'retired');
  const liveAtoms = optionalNumber(block, 'liveAtoms');
  if (admitted === null || retired === null || liveAtoms === null) return undefined;
  const causes = Array.isArray(block.retiredByCause)
    ? block.retiredByCause.flatMap((row) => {
        if (row === null || typeof row !== 'object') return [];
        const { cause, count } = row as Record<string, unknown>;
        if (typeof cause !== 'string' || typeof count !== 'number') return [];
        return [{ cause, count }];
      })
    : undefined;
  return {
    admitted,
    retired,
    liveAtoms,
    ...(causes ? { retiredByCause: causes } : {}),
    ledgerEmpty: block.ledgerEmpty === true,
  };
}

/** The spend block. Same rule - `costPerCitedAtomUsd` is null when unmeasured. */
function readSpend(value: unknown): LoopMetrics['spend'] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const block = value as Record<string, unknown>;
  const writeSpendCents = optionalNumber(block, 'writeSpendCents');
  const writeSpendUsd = optionalNumber(block, 'writeSpendUsd');
  const spendRows = optionalNumber(block, 'spendRows');
  const citedAtoms = optionalNumber(block, 'citedAtoms');
  if (
    writeSpendCents === null ||
    writeSpendUsd === null ||
    spendRows === null ||
    citedAtoms === null
  ) {
    return undefined;
  }
  return {
    writeSpendCents,
    writeSpendUsd,
    spendRows,
    unpricedRows: optionalNumber(block, 'unpricedRows') ?? 0,
    citedAtoms,
    costPerCitedAtomUsd: optionalNumber(block, 'costPerCitedAtomUsd'),
  };
}

/**
 * The four numbers `doctor` prints, computed server-side.
 *
 * Server-side on purpose: the same computation feeds the
 * webapp's Insights and the weekly PR, and a second definition living in a CLI
 * is exactly the drift that makes two surfaces disagree about one loop.
 */
export async function fetchLoopMetrics(
  apiUrl: string,
  mcpToken: string,
  params: { originUrl?: string; windowDays?: number } = {},
  fetchImpl?: typeof fetch
): Promise<LoopMetrics> {
  const query = new URLSearchParams();
  if (params.originUrl) query.set('originUrl', params.originUrl);
  if (params.windowDays) query.set('windowDays', String(params.windowDays));
  const suffix = query.toString() === '' ? '' : `?${query.toString()}`;
  const body = await apiRequest<unknown>(`${apiUrl}/context/loop-metrics${suffix}`, {
    bearer: mcpToken,
    fetchImpl,
  });
  return parseLoopMetrics(unwrap<unknown>(body, 'loop-metrics'));
}
