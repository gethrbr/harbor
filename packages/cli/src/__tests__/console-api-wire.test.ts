// console-api.ts on the wire: the routes, methods and bodies the terminal's
// Review, Knowledge, Spaces, Guardrails, Handoffs and Settings commands send,
// and how each answer is read back. `fetch` is a fake that answers by route
// and records every request; the commands' own tests mock this module whole.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from '../console-api.js';
import type { KnowledgeRow, ReviewItem, Session } from '../console-api.js';

const S: Session = { apiUrl: 'http://api.test/v1', token: 'tok', workspaceId: 'w1', webUrl: 'http://web.test' };
const CTX = `${S.apiUrl}/workspaces/w1/context`;

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly auth: string | null;
}

let sent: Sent[];
/** What the fake server answers: by `METHOD url`, falling back to `{}`. */
let answers: Map<string, unknown>;
/** Answers handed out in order for one route, when a test needs several. */
let queued: Map<string, unknown[]>;

function answer(method: string, url: string, body: unknown): void {
  answers.set(`${method} ${url}`, body);
}

beforeEach(() => {
  sent = [];
  answers = new Map();
  queued = new Map();
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    sent.push({
      url,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      auth: headers['Authorization'] ?? null,
    });
    const key = `${method} ${url}`;
    const line = queued.get(key);
    const body = line && line.length > 0 ? line.shift() : answers.has(key) ? answers.get(key) : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const rule = (id: string, kind: 'rule' | 'memory' = 'rule'): KnowledgeRow => ({
  id,
  kind,
  text: id,
  status: 'DRAFT',
  spaceId: null,
  scopeLevel: 'WORKSPACE',
  createdAt: '2026-01-01T00:00:00.000Z',
});

describe('signedInSession', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-console-api-'));
    process.env['HARBOR_HOME'] = home;
  });
  afterEach(async () => {
    delete process.env['HARBOR_HOME'];
    await rm(home, { recursive: true, force: true });
  });

  it('builds the session from the stored sign-in and the endpoints given', async () => {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'auth.json'), JSON.stringify({ runnerToken: 'rt', workspaceId: 'ws9', apiUrl: 'http://old/v1' }));
    const session = await api.signedInSession({ apiUrl: 'http://a/v1', mcpUrl: 'http://a/mcp', webUrl: 'http://a' });
    expect(session).toEqual({ apiUrl: 'http://a/v1', token: 'rt', workspaceId: 'ws9', webUrl: 'http://a' });
  });

  it('says how to set up when there is no sign-in', async () => {
    await expect(
      api.signedInSession({ apiUrl: 'http://a/v1', mcpUrl: 'http://a/mcp', webUrl: 'http://a' })
    ).rejects.toThrow(/not set up on this machine yet/);
  });
});

describe('Review', () => {
  it('lists pending proposals, drops rows with no id, and reads an old server\'s projectId as the Space', async () => {
    answer('GET', `${CTX}/recommendations?status=PENDING`, {
      data: [
        { id: 'r1', type: 'CONVENTION', body: 'b', projectId: 'p_old' },
        { id: 'r2', type: 'FACT', body: 'b', spaceId: 'p_new' },
        { type: 'FACT', body: 'no id' },
        null,
      ],
    });
    const items = await api.listReviewItems(S);
    expect(items.map((item) => [item.id, item.spaceId])).toEqual([
      ['r1', 'p_old'],
      ['r2', 'p_new'],
    ]);
    expect(sent[0]?.auth).toBe('Bearer tok');
  });

  it('reads a non-list answer as no proposals', async () => {
    answer('GET', `${CTX}/recommendations?status=PENDING`, { data: { nope: true } });
    expect(await api.listReviewItems(S)).toEqual([]);
  });

  it('approves as-is, with an edited rule body, or with an edited memory content', async () => {
    const convention = { id: 'r1', type: 'CONVENTION' } as ReviewItem;
    const fact = { id: 'f1', type: 'FACT' } as ReviewItem;
    await api.approveReviewItem(S, convention);
    await api.approveReviewItem(S, convention, 'new body');
    await api.approveReviewItem(S, fact, 'new content');
    expect(sent.map((call) => [call.method, call.url, call.body])).toEqual([
      ['POST', `${CTX}/recommendations/r1/approve`, {}],
      ['POST', `${CTX}/recommendations/r1/approve`, { body: 'new body' }],
      ['POST', `${CTX}/recommendations/f1/approve`, { content: 'new content' }],
    ]);
  });

  it('bulk-approves 50 a request, adds up the counts and keeps the first error', async () => {
    const url = `${CTX}/recommendations/bulk-approve`;
    queued.set(`POST ${url}`, [
      { approved: 49, failed: 1, results: [{ ok: true }, { ok: false, error: 'first' }] },
      { approved: 19, failed: 1, results: [{ ok: false, error: 'second' }] },
    ]);
    const ids = Array.from({ length: 70 }, (_, index) => `id${index}`);
    const outcome = await api.approveReviewItems(S, ids);
    expect(outcome).toEqual({ approved: 68, failed: 2, firstError: 'first' });
    expect(sent).toHaveLength(2);
    expect((sent[0]?.body as { items: unknown[] }).items).toHaveLength(50);
    expect((sent[1]?.body as { items: unknown[] }).items[0]).toEqual({ recommendationId: 'id50' });
  });

  it('sends nothing to bulk-approve an empty list', async () => {
    expect(await api.approveReviewItems(S, [])).toEqual({ approved: 0, failed: 0, firstError: null });
    expect(sent).toEqual([]);
  });

  it('bulk-dismisses in chunks and names every id that failed', async () => {
    const url = `${CTX}/recommendations/bulk-dismiss`;
    queued.set(`POST ${url}`, [
      { dismissed: 49, failed: 1, results: [{ ok: false, recommendationId: 'id3', error: 'gone' }] },
      { dismissed: 0, failed: 2, results: [{ ok: false, recommendationId: 'id51' }, { ok: false }, { ok: true }] },
    ]);
    const ids = Array.from({ length: 52 }, (_, index) => `id${index}`);
    const outcome = await api.dismissReviewItems(S, ids);
    expect(outcome).toEqual({ dismissed: 49, failed: 3, firstError: 'gone', failedIds: ['id3', 'id51'] });
    expect((sent[1]?.body as { recommendationIds: string[] }).recommendationIds).toEqual(['id50', 'id51']);
  });

  it('dismisses one proposal', async () => {
    await api.dismissReviewItem(S, 'r9');
    expect(sent[0]).toMatchObject({ method: 'POST', url: `${CTX}/recommendations/r9/dismiss` });
  });
});

describe('rules and memories', () => {
  it('lists rules and memories together, newest first, naming a memory by its title', async () => {
    answer('GET', `${CTX}/conventions?status=ACTIVE`, [
      { id: 'c1', body: 'use pnpm', status: 'ACTIVE', spaceId: null, scopeLevel: 'WORKSPACE', createdAt: '2026-01-01' },
    ]);
    answer('GET', `${CTX}/memories?status=ACTIVE`, [
      { id: 'm1', name: 'DB', content: 'is postgres', status: 'ACTIVE', projectId: 'p1', scopeLevel: 'PROJECT', createdAt: '2026-02-01' },
      { id: 'm2', name: '', content: 'untitled', status: 'ACTIVE', spaceId: null, scopeLevel: 'WORKSPACE', createdAt: '2025-12-01' },
    ]);
    const rows = await api.listKnowledge(S, 'ACTIVE');
    expect(rows.map((row) => [row.id, row.kind, row.text, row.spaceId])).toEqual([
      ['m1', 'memory', 'DB: is postgres', 'p1'],
      ['c1', 'rule', 'use pnpm', null],
      ['m2', 'memory', 'untitled', null],
    ]);
  });

  it('reads a non-list answer for either half as none', async () => {
    answer('GET', `${CTX}/conventions?status=DRAFT`, { data: { odd: 1 } });
    answer('GET', `${CTX}/memories?status=DRAFT`, { data: 'odd' });
    // A string `data` is unwrapped and then not a list.
    expect(await api.listKnowledge(S, 'DRAFT')).toEqual([]);
  });

  it('adds a rule for every Space, or for one Space', async () => {
    answer('POST', `${CTX}/conventions`, { id: 'c2', body: 'x', status: 'ACTIVE', spaceId: 'p1', scopeLevel: 'PROJECT', createdAt: 'now' });
    await api.addRule(S, 'x', null);
    const created = await api.addRule(S, 'x', { id: 'p1', name: 'Shop' });
    expect(sent[0]?.body).toEqual({ body: 'x', category: 'OTHER', status: 'ACTIVE', scopeLevel: 'WORKSPACE' });
    expect(sent[1]?.body).toEqual({ body: 'x', category: 'OTHER', status: 'ACTIVE', scopeLevel: 'PROJECT', spaceIds: ['p1'] });
    expect(created).toMatchObject({ id: 'c2', kind: 'rule', spaceId: 'p1' });
  });

  it('edits, sets status and archives through the row\'s own route', async () => {
    await api.editKnowledge(S, rule('c1'), 'new');
    await api.editKnowledge(S, rule('m1', 'memory'), 'new');
    await api.setKnowledgeStatus(S, rule('m1', 'memory'), 'ARCHIVED');
    await api.archiveKnowledge(S, rule('c1'));
    expect(sent.map((call) => [call.method, call.url.replace(CTX, ''), call.body])).toEqual([
      ['PATCH', '/conventions/c1', { body: 'new' }],
      ['PATCH', '/memories/m1', { content: 'new' }],
      ['PATCH', '/memories/m1', { status: 'ARCHIVED' }],
      ['DELETE', '/conventions/c1', undefined],
    ]);
  });

  it('approves drafts split by kind, and skips a kind with none', async () => {
    await api.approveDrafts(S, [rule('c1'), rule('c2')]);
    await api.approveDrafts(S, [rule('m1', 'memory')]);
    await api.approveDrafts(S, []);
    expect(sent.map((call) => [call.url.replace(CTX, ''), call.body])).toEqual([
      ['/conventions/bulk-status', { ids: ['c1', 'c2'], status: 'ACTIVE' }],
      ['/memories/bulk-status', { ids: ['m1'], status: 'ACTIVE' }],
    ]);
  });

  it('moves rows to one Space or to every Space and adds up what moved', async () => {
    answer('PATCH', `${CTX}/conventions/bulk-rescope`, { rescoped: 2 });
    answer('PATCH', `${CTX}/memories/bulk-rescope`, { data: null });
    const moved = await api.rescopeKnowledge(S, [rule('c1'), rule('c2'), rule('m1', 'memory')], { id: 'p1', name: 'Shop' });
    expect(moved).toEqual({ rescoped: 2 });
    expect(sent[0]?.body).toEqual({ ids: ['c1', 'c2'], scopeLevel: 'PROJECT', spaceId: 'p1' });
    expect(sent[1]?.body).toEqual({ ids: ['m1'], scopeLevel: 'PROJECT', spaceId: 'p1' });

    sent = [];
    await api.rescopeKnowledge(S, [rule('m1', 'memory')], null);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ ids: ['m1'], scopeLevel: 'WORKSPACE', spaceId: null });
  });

  it('reads both stale queues, dropping rows with no id, and marks one reviewed', async () => {
    answer('GET', `${CTX}/queues`, { pruning: [{ id: 'c1' }, { title: 'x' }], verification: 'nope' });
    expect(await api.listQueues(S)).toEqual({ pruning: [{ id: 'c1' }], verification: [] });
    const at = new Date('2026-03-01T00:00:00.000Z');
    await api.markReviewed(S, { id: 'c1', kind: 'CONVENTION' }, at);
    await api.markReviewed(S, { id: 'm1', kind: 'FACT' }, at);
    expect(sent.slice(1).map((call) => [call.url.replace(CTX, ''), call.body])).toEqual([
      ['/conventions/c1', { lastReviewedAt: '2026-03-01T00:00:00.000Z' }],
      ['/memories/m1', { lastReviewedAt: '2026-03-01T00:00:00.000Z' }],
    ]);
  });
});

describe('Spaces and how-tos', () => {
  it('renames and deletes a Space', async () => {
    await api.renameSpace(S, { id: 'p1', name: 'Old' }, 'New');
    await api.deleteSpace(S, { id: 'p1', name: 'Old' });
    expect(sent.map((call) => [call.method, call.url, call.body])).toEqual([
      ['PUT', `${S.apiUrl}/spaces/p1`, { name: 'New' }],
      ['DELETE', `${S.apiUrl}/spaces/p1`, undefined],
    ]);
  });

  it('lists, reads, archives and reverts how-tos', async () => {
    answer('GET', `${CTX}/how-tos`, [{ id: 'h1', projectId: 'p1' }, { nope: 1 }]);
    answer('GET', `${CTX}/how-tos/h1`, { id: 'h1', projectId: 'p2', revisions: [] });
    answer('POST', `${CTX}/how-tos/h1/revert`, { id: 'h1', spaceId: 'p3' });
    expect((await api.listHowTos(S)).map((row) => [row.id, row.spaceId])).toEqual([['h1', 'p1']]);
    expect((await api.getHowTo(S, 'h1')).spaceId).toBe('p2');
    await api.archiveHowTo(S, 'h1');
    expect((await api.revertHowTo(S, 'h1', 3)).spaceId).toBe('p3');
    expect(sent[3]?.body).toEqual({ version: 3 });
    expect(sent[2]).toMatchObject({ method: 'POST', url: `${CTX}/how-tos/h1/archive` });
  });

  it('counts held how-to edits, and reads an odd answer as none', async () => {
    answer('GET', `${CTX}/how-tos/held`, [{ howToId: 'h1', version: 2 }, { howToId: 'h2', version: 'x' }]);
    expect(await api.countHeldHowToEdits(S)).toBe(2);
    expect(await api.listHeldHowToEdits(S)).toEqual([{ howToId: 'h1', version: 2 }]);
    answer('GET', `${CTX}/how-tos/held`, { data: { odd: true } });
    expect(await api.countHeldHowToEdits(S)).toBe(0);
    expect(await api.listHeldHowToEdits(S)).toEqual([]);
  });

  it('approves or rejects one held edit by its version', async () => {
    const edit = { howToId: 'h1', version: 4 } as api.HeldHowToEdit;
    await api.decideHowToEdit(S, edit, 'reject');
    expect(sent[0]).toMatchObject({ method: 'POST', url: `${CTX}/how-tos/h1/revisions/4/reject` });
  });
});

describe('Guardrails', () => {
  const G = `${CTX}/guardrails`;

  it('lists guardrails with their Space, and reads an odd answer as none', async () => {
    answer('GET', G, [{ id: 'g1', projectId: 'p1', matcher: { id: 'k' } }]);
    expect((await api.listGuardrails(S))[0]?.spaceId).toBe('p1');
    answer('GET', G, { data: 'x' });
    expect(await api.listGuardrails(S)).toEqual([]);
  });

  it('sets a mode, deletes, creates and updates', async () => {
    answer('POST', G, { id: 'g2', spaceId: null });
    answer('PATCH', `${G}/g2`, { id: 'g2', projectId: 'p9' });
    await api.setGuardrailMode(S, 'g1', 'BLOCK');
    await api.deleteGuardrail(S, 'g1');
    await api.createGuardrail(S, { command: 'git push --force', title: 'No force push' });
    expect((await api.updateGuardrail(S, 'g2', { title: 'T' })).spaceId).toBe('p9');
    await api.createGuardrailFromDraft(S, { matcher: { kind: 'file' }, title: 'F', conventionId: 'c1' });
    expect(sent.map((call) => [call.method, call.url.replace(G, ''), call.body])).toEqual([
      ['PATCH', '/g1/mode', { mode: 'BLOCK' }],
      ['DELETE', '/g1', undefined],
      ['POST', '', { command: 'git push --force', title: 'No force push', origin: 'AUTHORED' }],
      ['PATCH', '/g2', { title: 'T' }],
      ['POST', '', { matcher: { kind: 'file' }, title: 'F', conventionId: 'c1', origin: 'AUTHORED' }],
    ]);
  });

  it('counts catches per key since a moment, skipping malformed rows', async () => {
    const since = new Date('2026-01-01T00:00:00.000Z');
    const url = `${G}/stats?since=${encodeURIComponent(since.toISOString())}`;
    answer('GET', url, [{ candidateKey: 'a', fires: 3 }, { candidateKey: 'b', fires: '2' }, { fires: 1 }]);
    const counts = await api.guardrailCatches(S, since);
    expect([...counts]).toEqual([['a', 3]]);
    answer('GET', `${G}/stats`, { data: null });
    // `data: null` unwraps to null, which is not a list.
    expect((await api.guardrailCatches(S)).size).toBe(0);
  });

  it('reads the library and the suggestions with defaults for missing parts', async () => {
    answer('GET', `${G}/library`, { entries: [{ id: 'l1' }] });
    expect(await api.guardrailLibrary(S)).toEqual([{ id: 'l1' }]);
    answer('GET', `${G}/library`, { entries: 'x' });
    expect(await api.guardrailLibrary(S)).toEqual([]);

    answer('GET', `${G}/suggestions`, { suggestions: [{ key: 's1' }], undrafted: 4 });
    expect(await api.guardrailSuggestions(S)).toEqual({ suggestions: [{ key: 's1' }], undrafted: 4 });
    answer('GET', `${G}/suggestions`, { undrafted: 'x' });
    expect(await api.guardrailSuggestions(S)).toEqual({ suggestions: [], undrafted: 0 });
  });

  it('accepts suggestions and dismisses one with a note', async () => {
    answer('POST', `${G}/suggestions/accept`, { created: [{ id: 'g1', key: 'k', title: 't' }] });
    expect(await api.acceptGuardrails(S, ['k', 'gone'])).toEqual({ created: [{ id: 'g1', key: 'k', title: 't' }], missing: [] });
    expect(sent[0]?.body).toEqual({ keys: ['k', 'gone'] });

    answer('POST', `${G}/suggestions/dismiss`, { proposalId: 'r5' });
    expect(await api.dismissGuardrailSuggestion(S, 'k', 'we need it')).toEqual({ proposalId: 'r5' });
    answer('POST', `${G}/suggestions/dismiss`, {});
    expect(await api.dismissGuardrailSuggestion(S, 'k', null)).toEqual({ proposalId: null });
    expect(sent[2]?.body).toEqual({ key: 'k', note: null });
  });

  it('reads and edits the approved MCP servers list', async () => {
    answer('GET', `${G}/approved-servers`, {});
    expect(await api.approvedServers(S)).toEqual({ guardrail: null, servers: [], offList: [] });
    answer('POST', `${G}/approved-servers`, { guardrail: { id: 'g1', projectId: 'p1' }, servers: ['github'], offList: [] });
    const edited = await api.editApprovedServers(S, { add: 'github' });
    expect(edited.guardrail?.spaceId).toBe('p1');
    expect(edited.servers).toEqual(['github']);
    expect(sent[1]?.body).toEqual({ add: 'github' });
  });

  it('drafts from rules, from a sentence and from one rule', async () => {
    answer('POST', `${G}/suggestions/draft`, { drafted: 2 });
    expect(await api.draftGuardrailSuggestions(S)).toEqual({ drafted: 2, remaining: 0 });
    answer('POST', `${G}/draft-intent`, { outcome: 'rules', rules: [], wouldPass: [], leftToTheRule: null, questions: [] });
    expect((await api.draftGuardrailIntent(S, 'never push to main')).outcome).toBe('rules');
    expect(sent[1]?.body).toEqual({ intent: 'never push to main' });
    answer('POST', `${G}/draft`, { outcome: 'unbindable', conventionId: 'c1', matcher: null, title: 't', reason: 'r' });
    expect((await api.draftGuardrailFromRule(S, 'c1')).outcome).toBe('unbindable');
    expect(sent[2]?.body).toEqual({ conventionId: 'c1' });
  });

  it('reads a null draft answer as failed', async () => {
    answer('POST', `${G}/draft-intent`, { data: null });
    expect(await api.draftGuardrailIntent(S, 'x')).toEqual({ outcome: 'failed' });
  });
});

describe('guardrailDraftsAvailable', () => {
  it('reads /health\'s guardrailDrafts flag', async () => {
    answer('GET', `${S.apiUrl}/health`, { guardrailDrafts: true });
    expect(await api.guardrailDraftsAvailable(S)).toBe(true);
    answer('GET', `${S.apiUrl}/health`, { guardrailDrafts: false });
    expect(await api.guardrailDraftsAvailable(S)).toBe(false);
  });

  it('says it does not know for an older app, an error status, or no answer', async () => {
    answer('GET', `${S.apiUrl}/health`, { ok: true });
    expect(await api.guardrailDraftsAvailable(S)).toBeNull();
    vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }));
    expect(await api.guardrailDraftsAvailable(S)).toBeNull();
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await api.guardrailDraftsAvailable(S)).toBeNull();
  });
});

describe('Handoffs, Home and Settings', () => {
  const W = `${S.apiUrl}/workspaces/w1`;

  it('lists one box of handoffs and withdraws one', async () => {
    answer('GET', `${W}/handoffs?box=to-me`, [{ id: 'h1' }]);
    expect(await api.listHandoffs(S, 'to-me')).toEqual([{ id: 'h1' }]);
    answer('GET', `${W}/handoffs?box=mine`, { data: 'x' });
    expect(await api.listHandoffs(S, 'mine')).toEqual([]);
    await api.withdrawHandoff(S, 'h1');
    expect(sent[2]).toMatchObject({ method: 'POST', url: `${W}/handoffs/h1/cancel` });
  });

  it('reads impact for a window', async () => {
    answer('GET', `${CTX}/impact?windowDays=30`, { data: { windowDays: 30 } });
    expect(await api.getImpact(S, 30)).toEqual({ windowDays: 30 });
  });

  it('reads and saves brain settings, previews a retire window and sets the budget', async () => {
    answer('GET', `${W}/agent-settings`, { kgAutoMode: 'hybrid' });
    expect((await api.getBrainSettings(S)).kgAutoMode).toBe('hybrid');
    await api.saveBrainSettings(S, { learnFromCorrections: false });
    await api.previewRetire(S, 90, []);
    await api.previewRetire(S, 60, ['FACT', 'GOTCHA']);
    answer('GET', `${CTX}/overview/char-budget`, { budget: null, effectiveBudget: 8000 });
    expect((await api.getCharBudget(S)).effectiveBudget).toBe(8000);
    await api.setCharBudget(S, null);
    expect(sent.map((call) => [call.method, call.url, call.body])).toEqual([
      ['GET', `${W}/agent-settings`, undefined],
      ['PUT', `${W}/agent-settings`, { learnFromCorrections: false }],
      ['GET', `${W}/agent-settings/unused-retire-preview?days=90`, undefined],
      ['GET', `${W}/agent-settings/unused-retire-preview?days=60&exempt=FACT,GOTCHA`, undefined],
      ['GET', `${CTX}/overview/char-budget`, undefined],
      ['PUT', `${CTX}/overview/char-budget`, { budget: null }],
    ]);
  });
});
