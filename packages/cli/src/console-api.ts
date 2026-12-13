// The calls behind `harbor review`, `harbor rules` and `harbor spaces`: the same
// routes the web app's Review, Knowledge and Spaces pages use, so the terminal
// and the browser are two doors to one server and never disagree.
//
// One seam for the three commands. Their tests mock this module, the way
// bind.test.ts mocks api.js, and nothing here holds state.

import { apiRequest, readSpaceId, unwrap, type Space, type RequestOptions } from './api.js';
import { readAuth } from './auth/store.js';
import { NotSignedInError } from './commands/bind.js';
import type { Endpoints } from './endpoints.js';

/** Where a console command talks to, and as whom. */
export interface Session {
  readonly apiUrl: string;
  readonly token: string;
  readonly workspaceId: string;
  readonly webUrl: string;
}

/** The stored sign-in, or the error that says how to get one. */
export async function signedInSession(endpoints: Endpoints): Promise<Session> {
  const auth = await readAuth();
  if (!auth) throw new NotSignedInError();
  return {
    apiUrl: endpoints.apiUrl,
    token: auth.runnerToken,
    workspaceId: auth.workspaceId,
    webUrl: endpoints.webUrl,
  };
}

const context = (s: Session, path: string): string =>
  `${s.apiUrl}/workspaces/${s.workspaceId}/context/${path}`;

/**
 * A row with its Space under the new name. A server from before 0.7.0 sends
 * only `projectId`, the name a Space had then.
 */
function withSpaceId<T extends { readonly spaceId: string | null }>(row: T): T {
  return { ...row, spaceId: readSpaceId(row as unknown as Record<string, unknown>) };
}

function rowsWithSpaceId<T extends { readonly id: string; readonly spaceId: string | null }>(rows: unknown): T[] {
  if (!Array.isArray(rows)) return [];
  return (rows as T[]).filter((r) => typeof r?.id === 'string').map(withSpaceId);
}

async function call<T>(
  s: Session,
  url: string,
  what: string,
  init: Pick<RequestOptions, 'method' | 'body'> = {}
): Promise<T> {
  const body = await apiRequest<unknown>(url, { ...init, bearer: s.token });
  return unwrap<T>(body, what);
}

// ─── Review ──────────────────────────────────────────────────────────

export type ReviewKind = 'CONVENTION' | 'FACT' | 'PATTERN' | 'GOTCHA';

/** One proposal waiting on the Review page, as much of it as the terminal shows. */
export interface ReviewItem {
  readonly id: string;
  readonly type: ReviewKind;
  readonly body: string;
  readonly spaceId: string | null;
  readonly sourceType: string | null;
  readonly createdAt: string;
  readonly fact: { readonly name: string; readonly content: string } | null;
}

export async function listReviewItems(s: Session): Promise<ReviewItem[]> {
  const rows = await call<unknown>(s, context(s, 'recommendations?status=PENDING'), 'review');
  return rowsWithSpaceId<ReviewItem>(rows);
}

/**
 * Approve one. `text` replaces what lands: a rule's body or a memory's
 * content, as the Review page's inline editor sends it.
 */
export async function approveReviewItem(s: Session, item: ReviewItem, text?: string): Promise<void> {
  const edit =
    text === undefined ? {} : item.type === 'FACT' ? { content: text } : { body: text };
  await call<unknown>(s, context(s, `recommendations/${item.id}/approve`), 'approve', {
    method: 'POST',
    body: edit,
  });
}

/** The server's cap on one bulk-approve request. */
const BULK_APPROVE_CHUNK = 50;

/** Approve these as they are, 50 a request; how many landed and why the first did not. */
export async function approveReviewItems(
  s: Session,
  ids: readonly string[]
): Promise<{ approved: number; failed: number; firstError: string | null }> {
  let approved = 0;
  let failed = 0;
  let firstError: string | null = null;
  for (let i = 0; i < ids.length; i += BULK_APPROVE_CHUNK) {
    const chunk = ids.slice(i, i + BULK_APPROVE_CHUNK);
    const result = await call<{
      approved: number;
      failed: number;
      results: Array<{ ok: boolean; error?: string }>;
    }>(s, context(s, 'recommendations/bulk-approve'), 'bulk approve', {
      method: 'POST',
      body: { items: chunk.map((recommendationId) => ({ recommendationId })) },
    });
    approved += result.approved;
    failed += result.failed;
    firstError ??= result.results.find((r) => !r.ok)?.error ?? null;
  }
  return { approved, failed, firstError };
}

export async function dismissReviewItem(s: Session, id: string): Promise<void> {
  await call<unknown>(s, context(s, `recommendations/${id}/dismiss`), 'dismiss', { method: 'POST' });
}

// ─── Rules and memories ──────────────────────────────────────────────

export type RuleStatus = 'ACTIVE' | 'DRAFT' | 'ARCHIVED';

/** A rule or a memory, the two things the Knowledge page lists as what agents get. */
export interface KnowledgeRow {
  readonly id: string;
  readonly kind: 'rule' | 'memory';
  readonly text: string;
  readonly status: RuleStatus;
  readonly spaceId: string | null;
  readonly scopeLevel: 'WORKSPACE' | 'PROJECT';
  readonly createdAt: string;
}

interface ConventionWire {
  id: string;
  body: string;
  status: RuleStatus;
  spaceId: string | null;
  scopeLevel: 'WORKSPACE' | 'PROJECT';
  createdAt: string;
}
interface MemoryWire {
  id: string;
  name: string;
  content: string;
  status: RuleStatus;
  spaceId: string | null;
  scopeLevel: 'WORKSPACE' | 'PROJECT';
  createdAt: string;
}

const fromConvention = (c: ConventionWire): KnowledgeRow => ({
  id: c.id,
  kind: 'rule',
  text: c.body,
  status: c.status,
  spaceId: readSpaceId(c as unknown as Record<string, unknown>),
  scopeLevel: c.scopeLevel,
  createdAt: c.createdAt,
});
const fromMemory = (m: MemoryWire): KnowledgeRow => ({
  id: m.id,
  kind: 'memory',
  text: m.name ? `${m.name}: ${m.content}` : m.content,
  status: m.status,
  spaceId: readSpaceId(m as unknown as Record<string, unknown>),
  scopeLevel: m.scopeLevel,
  createdAt: m.createdAt,
});

/** Every rule and memory with this status, newest first. */
export async function listKnowledge(s: Session, status: RuleStatus): Promise<KnowledgeRow[]> {
  const [rules, memories] = await Promise.all([
    call<unknown>(s, context(s, `conventions?status=${status}`), 'rules'),
    call<unknown>(s, context(s, `memories?status=${status}`), 'memories'),
  ]);
  return [
    ...(Array.isArray(rules) ? (rules as ConventionWire[]).map(fromConvention) : []),
    ...(Array.isArray(memories) ? (memories as MemoryWire[]).map(fromMemory) : []),
  ].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
}

/** A new rule, live at once: one a person types is already reviewed. */
export async function addRule(s: Session, text: string, space: Space | null): Promise<KnowledgeRow> {
  const created = await call<ConventionWire>(s, context(s, 'conventions'), 'rule', {
    method: 'POST',
    body: {
      body: text,
      category: 'OTHER',
      status: 'ACTIVE',
      ...(space ? { scopeLevel: 'PROJECT', spaceIds: [space.id] } : { scopeLevel: 'WORKSPACE' }),
    },
  });
  return fromConvention(created);
}

const rowPath = (row: KnowledgeRow): string =>
  row.kind === 'rule' ? `conventions/${row.id}` : `memories/${row.id}`;

export async function editKnowledge(s: Session, row: KnowledgeRow, text: string): Promise<void> {
  await call<unknown>(s, context(s, rowPath(row)), 'edit', {
    method: 'PATCH',
    body: row.kind === 'rule' ? { body: text } : { content: text },
  });
}

export async function setKnowledgeStatus(s: Session, row: KnowledgeRow, status: RuleStatus): Promise<void> {
  await call<unknown>(s, context(s, rowPath(row)), 'status', { method: 'PATCH', body: { status } });
}

// ─── Spaces ──────────────────────────────────────────────────────────

export async function renameSpace(s: Session, space: Space, name: string): Promise<void> {
  await call<unknown>(s, `${s.apiUrl}/spaces/${space.id}`, 'space', { method: 'PUT', body: { name } });
}

export async function deleteSpace(s: Session, space: Space): Promise<void> {
  await call<unknown>(s, `${s.apiUrl}/spaces/${space.id}`, 'space', { method: 'DELETE' });
}

// ─── How-tos ─────────────────────────────────────────────────────────

/** One how-to as the How-tos page lists it. */
export interface HowToSummary {
  readonly id: string;
  readonly title: string;
  readonly whenToUse: string;
  readonly spaceId: string | null;
  readonly status: 'PENDING' | 'ACTIVE';
  readonly version: number;
  readonly openCount: number;
  readonly heldCount: number;
  readonly updatedAt: string;
}

/** One version of a how-to, newest first in {@link HowToDetail.revisions}. */
export interface HowToRevision {
  readonly version: number;
  readonly status: 'LIVE' | 'HELD' | 'REJECTED';
  readonly authorKind: 'AGENT' | 'PERSON';
  readonly author: { readonly name: string | null } | null;
  readonly revertOf: number | null;
  readonly createdAt: string;
}

export interface HowToDetail extends HowToSummary {
  readonly body: string;
  readonly revisions: readonly HowToRevision[];
}

const howTos = (s: Session, path = ''): string => context(s, `how-tos${path}`);

/** Every live or waiting how-to the person can read; the server stops at 500. */
export async function listHowTos(s: Session): Promise<HowToSummary[]> {
  const rows = await call<unknown>(s, howTos(s), 'how-tos');
  return rowsWithSpaceId<HowToSummary>(rows);
}

export async function getHowTo(s: Session, id: string): Promise<HowToDetail> {
  return withSpaceId(await call<HowToDetail>(s, howTos(s, `/${id}`), 'how-to'));
}

export async function archiveHowTo(s: Session, id: string): Promise<void> {
  await call<unknown>(s, howTos(s, `/${id}/archive`), 'archive', { method: 'POST' });
}

/** Restores a past version as a new live version that copies it. */
export async function revertHowTo(s: Session, id: string, version: number): Promise<HowToDetail> {
  return withSpaceId(await call<HowToDetail>(s, howTos(s, `/${id}/revert`), 'revert', { method: 'POST', body: { version } }));
}

/** Edits an agent made that wait for a person; Home counts them as waiting. */
export async function countHeldHowToEdits(s: Session): Promise<number> {
  const rows = await call<unknown>(s, howTos(s, '/held'), 'held how-to edits');
  return Array.isArray(rows) ? rows.length : 0;
}

// ─── Guardrails ──────────────────────────────────────────────────────

/** What a guardrail does when it matches. WARN is old and cannot be set. */
export type GuardrailMode = 'OBSERVE' | 'WARN' | 'HOLD' | 'BLOCK';
export const SETTABLE_MODES = ['OBSERVE', 'HOLD', 'BLOCK'] as const;
export type SettableMode = (typeof SETTABLE_MODES)[number];

export interface Guardrail {
  readonly id: string;
  readonly title: string;
  readonly mode: GuardrailMode;
  readonly spaceId: string | null;
  /**
   * `matcher.id` is the key the server counts fires by. `mcpApproved` is set
   * only on the approved MCP servers list.
   */
  readonly matcher: { readonly id: string; readonly mcpApproved?: readonly string[] };
}

const guardrails = (s: Session, path = ''): string => context(s, `guardrails${path}`);

/** Every guardrail the person can read, the strictest first. */
export async function listGuardrails(s: Session): Promise<Guardrail[]> {
  const rows = await call<unknown>(s, guardrails(s), 'guardrails');
  return Array.isArray(rows) ? (rows as Guardrail[]).map(withSpaceId) : [];
}

export async function setGuardrailMode(s: Session, id: string, mode: SettableMode): Promise<void> {
  await call<unknown>(s, guardrails(s, `/${id}/mode`), 'mode', { method: 'PATCH', body: { mode } });
}

/** Deletes it for good; the server keeps no archived copy. */
export async function deleteGuardrail(s: Session, id: string): Promise<void> {
  await call<unknown>(s, guardrails(s, `/${id}`), 'guardrail', { method: 'DELETE' });
}

/**
 * Fires per `matcher.id`, since a moment or ever. The Guardrails page counts
 * this way: a row's own `_count.fires` misses fires that came in before the
 * rule existed, because that link is only filled in from then on.
 */
export async function guardrailCatches(s: Session, since?: Date): Promise<Map<string, number>> {
  const query = since === undefined ? '' : `?since=${encodeURIComponent(since.toISOString())}`;
  const rows = await call<unknown>(s, guardrails(s, `/stats${query}`), 'catches');
  const byKey = new Map<string, number>();
  if (!Array.isArray(rows)) return byKey;
  for (const row of rows as Array<{ candidateKey?: unknown; fires?: unknown }>) {
    if (typeof row?.candidateKey === 'string' && typeof row.fires === 'number') byKey.set(row.candidateKey, row.fires);
  }
  return byKey;
}

/**
 * What a new guardrail catches: a command as you would type it, read by the
 * server the way Needs you's Block reads one, or a whole matcher as the
 * Guardrails page builds it (file and MCP tool rules).
 */
export type GuardrailCatch =
  | { readonly command: string }
  | { readonly matcher: Readonly<Record<string, unknown>> };

/** `POST /guardrails`. Every new guardrail watches first; set its mode after. */
export async function createGuardrail(
  s: Session,
  input: GuardrailCatch & { readonly title: string }
): Promise<Guardrail> {
  return withSpaceId(
    await call<Guardrail>(s, guardrails(s), 'guardrail', {
      method: 'POST',
      body: { ...input, origin: 'AUTHORED' },
    })
  );
}

/** What `PATCH /guardrails/:id` may change. A typed command keeps the rule's own id. */
export interface GuardrailEdit {
  readonly title?: string;
  readonly command?: string;
  readonly matcher?: Readonly<Record<string, unknown>>;
}

export async function updateGuardrail(s: Session, id: string, edit: GuardrailEdit): Promise<Guardrail> {
  return withSpaceId(await call<Guardrail>(s, guardrails(s, `/${id}`), 'guardrail', { method: 'PATCH', body: edit }));
}

/** One ready-made guardrail (`GET /guardrails/library`). Adding it files it under `id`. */
export interface LibraryEntry {
  readonly id: string;
  readonly command: string;
  readonly why: string;
  readonly severity: 'irreversible' | 'risky' | 'low';
  readonly shelf: string;
  /** The repo tools it is about. Empty means any git repo. */
  readonly tools: readonly string[];
}

export async function guardrailLibrary(s: Session): Promise<LibraryEntry[]> {
  const body = await call<{ entries?: unknown } | null>(s, guardrails(s, '/library'), 'library');
  return Array.isArray(body?.entries) ? (body.entries as LibraryEntry[]) : [];
}

/** Where a suggestion came from: the workspace's own work, or the catalog. */
export type SuggestionSource =
  | { readonly kind: 'rule'; readonly body: string; readonly statedBy?: string | null }
  | { readonly kind: 'deny'; readonly originUrl: string; readonly entry: string }
  | { readonly kind: 'script'; readonly originUrl: string; readonly file: string; readonly name: string }
  | { readonly kind: 'catalog'; readonly tools: readonly string[] };

/** One suggested guardrail (`GET /guardrails/suggestions`). */
export interface GuardrailSuggestion {
  readonly key: string;
  readonly command: string;
  readonly title: string;
  readonly severity: 'irreversible' | 'risky' | 'low';
  readonly sources: readonly SuggestionSource[];
  readonly fromWorkspace: boolean;
}

export interface SuggestionList {
  readonly suggestions: GuardrailSuggestion[];
  /** Live rules that might name a command and have not been read for one yet. */
  readonly undrafted: number;
}

export async function guardrailSuggestions(s: Session): Promise<SuggestionList> {
  const body = await call<Partial<SuggestionList> | null>(s, guardrails(s, '/suggestions'), 'suggestions');
  return {
    suggestions: Array.isArray(body?.suggestions) ? body.suggestions : [],
    undrafted: typeof body?.undrafted === 'number' ? body.undrafted : 0,
  };
}

/** `POST /guardrails/suggestions/accept`: a library id or a suggestion key becomes a guardrail that blocks. */
export interface AcceptResult {
  readonly created: ReadonlyArray<{ readonly id: string; readonly key: string; readonly title: string }>;
  /** Keys not offered any more: added elsewhere, dismissed, or gone. */
  readonly missing: readonly string[];
}

export async function acceptGuardrails(s: Session, keys: readonly string[]): Promise<AcceptResult> {
  const body = await call<Partial<AcceptResult> | null>(s, guardrails(s, '/suggestions/accept'), 'accept', {
    method: 'POST',
    body: { keys },
  });
  return { created: body?.created ?? [], missing: body?.missing ?? [] };
}

/** "Not for us": not suggested again. A reason goes to Review as a proposed rule. */
export async function dismissGuardrailSuggestion(
  s: Session,
  key: string,
  note: string | null
): Promise<{ proposalId: string | null }> {
  const body = await call<{ proposalId?: string | null } | null>(s, guardrails(s, '/suggestions/dismiss'), 'dismiss', {
    method: 'POST',
    body: { key, note },
  });
  return { proposalId: body?.proposalId ?? null };
}

/** One server the approved-servers list stopped or counted, from its fires. */
export interface OffListServer {
  readonly name: string;
  readonly stopped: number;
  readonly counted: number;
  readonly lastAt: string;
  /** False when the name approves nothing: an older Harbor's tool name, or a name with a part cut out. */
  readonly approvable: boolean;
}

/** The approved MCP servers list (`/guardrails/approved-servers`), as the Guardrails page shows it. */
export interface ApprovedServers {
  /** The list's row; null before the first server is allowed. */
  readonly guardrail: Guardrail | null;
  readonly servers: readonly string[];
  readonly offList: readonly OffListServer[];
}

function readApprovedServers(body: Partial<ApprovedServers> | null): ApprovedServers {
  return {
    guardrail: body?.guardrail ? withSpaceId(body.guardrail) : null,
    servers: body?.servers ?? [],
    offList: body?.offList ?? [],
  };
}

export async function approvedServers(s: Session): Promise<ApprovedServers> {
  return readApprovedServers(await call<Partial<ApprovedServers> | null>(s, guardrails(s, '/approved-servers'), 'approved servers'));
}

/** Allow one server, or take one off the list; the server checks the name. */
export async function editApprovedServers(
  s: Session,
  edit: { readonly add: string } | { readonly remove: string }
): Promise<ApprovedServers> {
  return readApprovedServers(
    await call<Partial<ApprovedServers> | null>(s, guardrails(s, '/approved-servers'), 'approved servers', {
      method: 'POST',
      body: edit,
    })
  );
}

// ─── Handoffs ────────────────────────────────────────────────────────

export interface Handoff {
  readonly id: string;
  readonly goal: string;
  readonly repo: string;
  readonly branch: string | null;
  readonly vendor: string | null;
  readonly createdAt: string;
  readonly offerUntil: string;
  readonly pickedAt: string | null;
  readonly cancelledAt: string | null;
  readonly from: { readonly name: string | null };
  readonly to: { readonly name: string | null } | null;
}

/** `mine`: handoffs this person left. `to-me`: ones left for them. The newest 100. */
export async function listHandoffs(s: Session, box: 'mine' | 'to-me'): Promise<Handoff[]> {
  const rows = await call<unknown>(s, `${s.apiUrl}/workspaces/${s.workspaceId}/handoffs?box=${box}`, 'handoffs');
  return Array.isArray(rows) ? (rows as Handoff[]) : [];
}

export async function withdrawHandoff(s: Session, id: string): Promise<void> {
  await call<unknown>(s, `${s.apiUrl}/workspaces/${s.workspaceId}/handoffs/${id}/cancel`, 'withdraw', { method: 'POST' });
}

// ─── Home ────────────────────────────────────────────────────────────

interface Metric {
  readonly value: number;
  readonly previous: number | null;
}

/** The part of the Home page's impact read the terminal prints. */
export interface Impact {
  readonly windowDays: number;
  readonly features: { readonly rules: number };
  /** The same, under the name an older server used. */
  readonly metrics: {
    readonly sessionsHelped: Metric;
    readonly delivered: Metric;
    readonly reused: Metric;
  };
}

export async function getImpact(s: Session, windowDays: 7 | 30 | 90): Promise<Impact> {
  return call<Impact>(s, context(s, `impact?windowDays=${windowDays}`), 'home');
}

// ─── Settings ────────────────────────────────────────────────────────

export type CaptureMode = 'manual' | 'hybrid' | 'auto';
export type RetireKind = 'CONVENTION' | 'PATTERN' | 'GOTCHA' | 'FACT';

/** The brain settings the terminal reads and writes; all are the workspace's. */
export interface BrainSettings {
  readonly kgAutoMode: CaptureMode | null;
  readonly reviewPolicy: 'all' | 'high_risk' | 'none' | null;
  readonly learnFromCorrections: boolean | null;
  readonly unusedRuleRetireDays: 60 | 90 | 180 | null;
  readonly unusedRuleRetireExemptKinds: readonly RetireKind[] | null;
}

/** The fields one save may send. `reviewPolicy` only ever rides with `kgAutoMode`. */
export type BrainSettingsChange =
  | { readonly kgAutoMode: CaptureMode; readonly reviewPolicy: 'high_risk' }
  | { readonly learnFromCorrections: boolean }
  | { readonly unusedRuleRetireDays: 60 | 90 | 180 | null }
  | { readonly unusedRuleRetireExemptKinds: readonly RetireKind[] };

const agentSettings = (s: Session, path = ''): string =>
  `${s.apiUrl}/workspaces/${s.workspaceId}/agent-settings${path}`;

export async function getBrainSettings(s: Session): Promise<BrainSettings> {
  return call<BrainSettings>(s, agentSettings(s), 'settings');
}

export async function saveBrainSettings(s: Session, change: BrainSettingsChange): Promise<void> {
  await call<unknown>(s, agentSettings(s), 'settings', { method: 'PUT', body: change });
}

/** What archiving unused rules after `days` would take, before it is turned on. */
export interface RetirePreview {
  readonly measured: boolean;
  readonly availableFrom: string | null;
  readonly eligibleCount: number;
  readonly perRunCap: number;
  readonly activeRules: number;
}

export async function previewRetire(s: Session, days: 60 | 90 | 180, exempt: readonly RetireKind[]): Promise<RetirePreview> {
  const query = `?days=${days}${exempt.length > 0 ? `&exempt=${exempt.join(',')}` : ''}`;
  return call<RetirePreview>(s, agentSettings(s, `/unused-retire-preview${query}`), 'preview');
}

/** Characters of knowledge per lookup. `budget` null means the default. */
export interface CharBudget {
  readonly budget: number | null;
  readonly effectiveBudget: number;
  readonly min: number;
  readonly max: number;
  readonly default: number;
}

const charBudget = (s: Session): string => context(s, 'overview/char-budget');

export async function getCharBudget(s: Session): Promise<CharBudget> {
  return call<CharBudget>(s, charBudget(s), 'budget');
}

export async function setCharBudget(s: Session, budget: number | null): Promise<void> {
  await call<unknown>(s, charBudget(s), 'budget', { method: 'PUT', body: { budget } });
}

// ─── Review's other rows, the Library's Space, the stale queues ──────
//
// The routes the page's inbox (`inbox-batch.ts`), its stale queues
// (`context-queues.ts`) and the Library's change of Space (`bulk-rescope`)
// use, so `harbor review` and `harbor rules move` write what the page writes.

/** Archive a rule or memory through the route the page's Archive uses (`DELETE`). */
export async function archiveKnowledge(s: Session, row: KnowledgeRow): Promise<void> {
  await call<unknown>(s, context(s, rowPath(row)), 'archive', { method: 'DELETE' });
}

/** The server's cap on one bulk-dismiss request, as the page sends them. */
const BULK_DISMISS_CHUNK = 50;

/** Dismiss these proposals, 50 a request; how many went and why the first did not. */
export async function dismissReviewItems(
  s: Session,
  ids: readonly string[]
): Promise<{ dismissed: number; failed: number; firstError: string | null; failedIds: readonly string[] }> {
  let dismissed = 0;
  let failed = 0;
  let firstError: string | null = null;
  const failedIds: string[] = [];
  for (let i = 0; i < ids.length; i += BULK_DISMISS_CHUNK) {
    const chunk = ids.slice(i, i + BULK_DISMISS_CHUNK);
    const result = await call<{
      dismissed: number;
      failed: number;
      results: Array<{ ok: boolean; recommendationId?: string; error?: string }>;
    }>(s, context(s, 'recommendations/bulk-dismiss'), 'bulk dismiss', {
      method: 'POST',
      body: { recommendationIds: chunk },
    });
    dismissed += result.dismissed;
    failed += result.failed;
    for (const row of result.results) {
      if (row.ok) continue;
      firstError ??= row.error ?? null;
      if (row.recommendationId) failedIds.push(row.recommendationId);
    }
  }
  return { dismissed, failed, firstError, failedIds };
}

/** Make draft rules and memories live: the inbox's Approve on drafts (`bulk-status`). */
export async function approveDrafts(s: Session, rows: readonly KnowledgeRow[]): Promise<void> {
  const rules = rows.filter((r) => r.kind === 'rule').map((r) => r.id);
  const memories = rows.filter((r) => r.kind === 'memory').map((r) => r.id);
  if (rules.length > 0) {
    await call<unknown>(s, context(s, 'conventions/bulk-status'), 'approve', { method: 'PATCH', body: { ids: rules, status: 'ACTIVE' } });
  }
  if (memories.length > 0) {
    await call<unknown>(s, context(s, 'memories/bulk-status'), 'approve', { method: 'PATCH', body: { ids: memories, status: 'ACTIVE' } });
  }
}

/** One edit an agent made to a how-to that waits for a person (`GET /how-tos/held`). */
export interface HeldHowToEdit {
  readonly howToId: string;
  readonly version: number;
  readonly title: string;
  readonly whenToUse: string;
  readonly spaceName: string;
  readonly liveVersion: number;
  readonly createdAt: string;
}

export async function listHeldHowToEdits(s: Session): Promise<HeldHowToEdit[]> {
  const rows = await call<unknown>(s, context(s, 'how-tos/held'), 'held how-to edits');
  if (!Array.isArray(rows)) return [];
  return (rows as HeldHowToEdit[]).filter((r) => typeof r?.howToId === 'string' && typeof r.version === 'number');
}

/** Approve or reject one held edit, as its Review row does. */
export async function decideHowToEdit(s: Session, edit: HeldHowToEdit, decision: 'approve' | 'reject'): Promise<void> {
  await call<unknown>(s, context(s, `how-tos/${edit.howToId}/revisions/${edit.version}/${decision}`), decision, { method: 'POST' });
}

/** One row of the stale queues (`GET /context/queues`). */
export interface QueueRow {
  readonly id: string;
  readonly kind: 'CONVENTION' | 'FACT';
  readonly title: string;
  readonly lastReviewedAt: string | null;
}

/** Both stale queues: rules no one used (pruning), and rules to check again (verification). */
export async function listQueues(s: Session): Promise<{ pruning: QueueRow[]; verification: QueueRow[] }> {
  const body = await call<{ pruning?: unknown; verification?: unknown } | null>(s, context(s, 'queues'), 'queues');
  const rows = (value: unknown): QueueRow[] =>
    Array.isArray(value) ? (value as QueueRow[]).filter((r) => typeof r?.id === 'string') : [];
  return { pruning: rows(body?.pruning), verification: rows(body?.verification) };
}

/** Keep and Confirm: the same write, `lastReviewedAt` now, as the page's queues send it. */
export async function markReviewed(s: Session, row: Pick<QueueRow, 'id' | 'kind'>, at: Date = new Date()): Promise<void> {
  const path = row.kind === 'CONVENTION' ? `conventions/${row.id}` : `memories/${row.id}`;
  await call<unknown>(s, context(s, path), 'review', { method: 'PATCH', body: { lastReviewedAt: at.toISOString() } });
}

/** The Library's change of Space (`bulk-rescope`): one Space, or every Space when null. */
export async function rescopeKnowledge(s: Session, rows: readonly KnowledgeRow[], space: Space | null): Promise<{ rescoped: number }> {
  const scope = space === null ? { scopeLevel: 'WORKSPACE', spaceId: null } : { scopeLevel: 'PROJECT', spaceId: space.id };
  let rescoped = 0;
  for (const [kind, path] of [['rule', 'conventions'], ['memory', 'memories']] as const) {
    const ids = rows.filter((r) => r.kind === kind).map((r) => r.id);
    if (ids.length === 0) continue;
    const result = await call<{ rescoped?: number } | null>(s, context(s, `${path}/bulk-rescope`), 'move', {
      method: 'PATCH',
      body: { ids, ...scope },
    });
    rescoped += result?.rescoped ?? 0;
  }
  return { rescoped };
}

// ─── Guardrail drafts (the page's three AI doors) ────────────────────

/** "Draft from your rules": reads live rules for commands; the suggestions list fills from it. */
export async function draftGuardrailSuggestions(s: Session): Promise<{ drafted: number; remaining: number }> {
  const body = await call<{ drafted?: number; remaining?: number } | null>(s, guardrails(s, '/suggestions/draft'), 'draft', {
    method: 'POST',
  });
  return { drafted: body?.drafted ?? 0, remaining: body?.remaining ?? 0 };
}

/** One rule the sentence drafter wrote. Its matcher has no `id`; the save names it. */
export interface IntentDraftRule {
  readonly kind: 'command' | 'file' | 'mcp';
  readonly matcher: Readonly<Record<string, unknown>>;
  readonly title: string;
  readonly reason: string;
  readonly wouldStop: readonly string[];
}

export type IntentDraft =
  | {
      readonly outcome: 'rules';
      readonly rules: readonly IntentDraftRule[];
      readonly wouldPass: readonly string[];
      readonly leftToTheRule: string | null;
      readonly questions: readonly string[];
    }
  | { readonly outcome: 'failed' };

/** "Describe it in words": the guardrails one sentence asks for. Writes nothing. */
export async function draftGuardrailIntent(s: Session, intent: string): Promise<IntentDraft> {
  const body = await call<IntentDraft | null>(s, guardrails(s, '/draft-intent'), 'draft', { method: 'POST', body: { intent } });
  return body ?? { outcome: 'failed' };
}

/** "Make this a guardrail": what one rule's command would be, or why it names none. Writes nothing. */
export interface RuleGuardrailDraft {
  readonly outcome: 'matcher' | 'unbindable' | 'failed';
  readonly conventionId: string;
  readonly matcher: Readonly<Record<string, unknown>> | null;
  readonly title: string;
  readonly reason: string | null;
}

export async function draftGuardrailFromRule(s: Session, conventionId: string): Promise<RuleGuardrailDraft> {
  return call<RuleGuardrailDraft>(s, guardrails(s, '/draft'), 'draft', { method: 'POST', body: { conventionId } });
}

/** `POST /guardrails` with a whole matcher and the rule it came from, as the page saves a draft. */
export async function createGuardrailFromDraft(
  s: Session,
  input: { readonly matcher: Readonly<Record<string, unknown>>; readonly title: string; readonly conventionId?: string }
): Promise<Guardrail> {
  return withSpaceId(
    await call<Guardrail>(s, guardrails(s), 'guardrail', { method: 'POST', body: { ...input, origin: 'AUTHORED' } })
  );
}

/**
 * Whether this Harbor can draft guardrails: it needs the draft model's key
 * (`/health`'s `guardrailDrafts`, which the page reads to show its drafting
 * boxes). Null when the app does not say: an older one, or no answer.
 */
export async function guardrailDraftsAvailable(s: Session): Promise<boolean | null> {
  try {
    const res = await fetch(`${s.apiUrl}/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { guardrailDrafts?: unknown };
    return typeof body.guardrailDrafts === 'boolean' ? body.guardrailDrafts : null;
  } catch {
    return null;
  }
}

// ─── Threads: what one chat taught Harbor ────────────────────────────

/** Where a learning stands: waiting, given to agents, or undone/dismissed/archived. */
export type SessionLearningStatus = 'staged' | 'live' | 'dismissed';

/** One thing Harbor learned from a chat's agent session (`GET /context/session-learnings`). */
export interface SessionLearning {
  /** The staged capture's id. */
  readonly id: string;
  /** `lrn_xxxx`, the id the agent was shown, when it has one. */
  readonly shortId: string | null;
  /** The rule as Harbor wrote it down. */
  readonly text: string;
  /** `CONVENTION`, `PATTERN`, `GOTCHA` or `FACT`; null when the capture named none. */
  readonly kind: string | null;
  readonly status: SessionLearningStatus;
  /** When it was captured, ISO. */
  readonly createdAt: string;
  /** Which of the asked session ids it came from. */
  readonly sessionId: string;
  /** The person's own words it came from, when the prompt hook vouched for them. */
  readonly said: string | null;
  /** The review item it became, once suggested. */
  readonly recommendationId: string | null;
  /** The rule it landed as, once approved. */
  readonly rule: { readonly type: 'convention' | 'fact'; readonly id: string } | null;
}

const LEARNING_STATUSES: readonly string[] = ['staged', 'live', 'dismissed'];

function stringOrNullField(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** One row of the answer, or null when it is not one. */
export function parseSessionLearning(value: unknown): SessionLearning | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  const { id, text, status, createdAt, sessionId } = row;
  if (typeof id !== 'string' || typeof text !== 'string' || typeof createdAt !== 'string' || typeof sessionId !== 'string') {
    return null;
  }
  if (typeof status !== 'string' || !LEARNING_STATUSES.includes(status)) return null;
  const rule = row['rule'] as Record<string, unknown> | null | undefined;
  return {
    id,
    shortId: stringOrNullField(row['shortId']),
    text,
    kind: stringOrNullField(row['kind']),
    status: status as SessionLearningStatus,
    createdAt,
    sessionId,
    said: stringOrNullField(row['said']),
    recommendationId: stringOrNullField(row['recommendationId']),
    rule:
      rule && (rule['type'] === 'convention' || rule['type'] === 'fact') && typeof rule['id'] === 'string'
        ? { type: rule['type'], id: rule['id'] }
        : null,
  };
}

/**
 * What Harbor learned from these agent sessions: the signed-in person's own
 * captures, oldest first. `timeoutMs` bounds the wait, since `harbor thread`
 * answers the chat with or without it.
 */
export async function listSessionLearnings(
  s: Session,
  sessionIds: readonly string[],
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<SessionLearning[]> {
  const query = `session-learnings?sessionIds=${encodeURIComponent(sessionIds.join(','))}`;
  const body = await apiRequest<unknown>(context(s, query), {
    bearer: s.token,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(signal === undefined ? {} : { signal }),
  });
  const rows = unwrap<unknown>(body, 'session-learnings');
  if (!Array.isArray(rows)) return [];
  return rows.map(parseSessionLearning).filter((row): row is SessionLearning => row !== null);
}
