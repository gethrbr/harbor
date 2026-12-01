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
  /** `matcher.id` is the key the server counts fires by. */
  readonly matcher: { readonly id: string };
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
