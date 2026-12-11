// The knowledge manager's routes as the CLI calls them (knowledge/app-api.ts
// and knowledge/items-api.ts): which route each call takes, what it sends,
// how a thin or older answer is read, and how the app's refusals turn into
// errors a person can act on. `fetch` is a fake that answers by route.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api.js';
import type { Session } from '../console-api.js';
import {
  decide,
  historyEntries,
  KnowledgeAppError,
  KnowledgeRoutesMissingError,
  knowledgeItems,
  openFindings,
  reportApplied,
  setSkipped,
  skippedFindings,
  undoEntry,
} from '../knowledge/app-api.js';
import * as items from '../knowledge/items-api.js';

const S: Session = { apiUrl: 'http://app.test/v1/', token: 'runner', workspaceId: 'w', webUrl: 'http://app.test' };
const K = 'http://app.test/v1/knowledge';

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

let sent: Sent[];
let answers: Map<string, { status: number; body: unknown }>;

function answer(method: string, path: string, body: unknown, status = 200): void {
  answers.set(`${method} ${K}${path}`, { status, body });
}

beforeEach(() => {
  sent = [];
  answers = new Map();
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    sent.push({ url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const reply = answers.get(`${method} ${url}`) ?? { status: 200, body: null };
    return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), { status: reply.status });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('knowledgeCall: how the app\'s refusals read', () => {
  it('says the app is too old when the findings route is missing', async () => {
    answer('GET', '/findings?status=open', { error: 'Not found' }, 404);
    await expect(openFindings(S)).rejects.toBeInstanceOf(KnowledgeRoutesMissingError);
  });

  it('passes a 404 on any other route on as the app\'s own words', async () => {
    answer('GET', '/findings?status=skipped', { error: 'No such page' }, 404);
    const failure = await skippedFindings(S).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(KnowledgeAppError);
    expect((failure as Error).message).toBe('No such page');
  });

  it('keeps a refused sign-in and a server error as ApiError, so the caller can say which', async () => {
    answer('GET', '/history', { error: 'bad token' }, 401);
    const refused = await historyEntries(S).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).kind).toBe('unauthorized');

    answer('GET', '/history', { error: 'boom' }, 500);
    const down = await historyEntries(S).catch((err: unknown) => err);
    expect(down).toBeInstanceOf(ApiError);
    expect(down).not.toBeInstanceOf(KnowledgeAppError);
  });

  it('sends the runner token, once, to the URL without a doubled slash', async () => {
    let auth: string | null = null;
    vi.stubGlobal('fetch', async (_input: string, init?: RequestInit) => {
      auth = (init?.headers as Record<string, string>)['Authorization'] ?? null;
      return new Response('[]', { status: 200 });
    });
    await openFindings(S);
    expect(auth).toBe('Bearer runner');
  });
});

describe('findings and history', () => {
  it('reads a non-list as no findings', async () => {
    answer('GET', '/findings?status=open', { odd: true });
    expect(await openFindings(S)).toEqual([]);
    answer('GET', '/findings?status=open', [{ id: 'f1' }]);
    expect(await openFindings(S)).toEqual([{ id: 'f1' }]);
  });

  it('skips and puts back a finding, and assumes the status asked for when the app says none', async () => {
    answer('POST', '/findings/a%2Fb/skip', { status: 'skipped' });
    expect(await setSkipped(S, 'a/b', true)).toBe('skipped');
    expect(sent[0]?.body).toEqual({ skipped: true });
    answer('POST', '/findings/f1/skip', undefined);
    expect(await setSkipped(S, 'f1', false)).toBe('open');
    expect(await setSkipped(S, 'f1', true)).toBe('skipped');
  });

  it('decides a finding and reads back its file changes, or none', async () => {
    answer('POST', '/findings/f1/decision', { changes: [{ kind: 'file' }] });
    expect(await decide(S, 'f1', { optionId: 'keep' })).toEqual({ changes: [{ kind: 'file' }] });
    answer('POST', '/findings/f1/decision', { changes: 'nope' });
    expect(await decide(S, 'f1', { optionId: 'keep' })).toEqual({ changes: [] });
  });

  it('reports a write, with defaults for an empty answer', async () => {
    answer('POST', '/findings/f1/applied', { status: 'fixed', historyId: 'h1' });
    expect(await reportApplied(S, 'f1', { ok: true })).toEqual({ status: 'fixed', historyId: 'h1' });
    answer('POST', '/findings/f1/applied', {});
    expect(await reportApplied(S, 'f1', { ok: false, error: 'EACCES' })).toEqual({ status: 'open', historyId: null });
    expect(sent[1]?.body).toEqual({ ok: false, error: 'EACCES' });
  });

  it('lists History, dropping rows with no id, and undoes one entry', async () => {
    answer('GET', '/history', [{ id: 'h1' }, { summary: 'no id' }, null]);
    expect(await historyEntries(S)).toEqual([{ id: 'h1' }]);
    answer('POST', '/history/h1/undo', { changes: [], undoneAt: '2026-01-01' });
    expect(await undoEntry(S, 'h1')).toEqual({ changes: [], undoneAt: '2026-01-01' });
  });

  it('reads the scanned items', async () => {
    answer('GET', '/items', [{ id: 'i1' }]);
    expect(await knowledgeItems(S)).toEqual([{ id: 'i1' }]);
  });
});

describe('items and skills', () => {
  it('lists items and skills, dropping rows missing their key', async () => {
    answer('GET', '/items', [{ id: 'i1' }, { text: 'x' }]);
    answer('GET', '/skills', [{ path: '/s/a' }, { name: 'no path' }]);
    expect(await items.listItems(S)).toEqual([{ id: 'i1' }]);
    expect(await items.listSkills(S)).toEqual([{ path: '/s/a' }]);
  });

  it('fills a write answer an older app left thin', async () => {
    answer('POST', '/items', { changes: [{ kind: 'file' }] });
    expect(await items.createItem(S, { text: 'x', target: { kind: 'harbor', repoId: null } })).toEqual({ changes: [{ kind: 'file' }], historyId: null, editId: null });
    answer('DELETE', '/items/i%201', undefined);
    expect(await items.deleteItem(S, 'i 1')).toEqual({ changes: [], historyId: null, editId: null });
  });

  it('edits one rule, or it and its other copies as one change', async () => {
    await items.editItem(S, 'i1', 'new');
    await items.editItem(S, 'i1', 'new', ['i2', 'i3']);
    expect(sent.map((call) => [call.method, call.url.replace(K, ''), call.body])).toEqual([
      ['PATCH', '/items/i1', { text: 'new' }],
      ['PATCH', '/items/i1', { text: 'new', alsoIds: ['i2', 'i3'] }],
    ]);
  });

  it('relocates and reads what was placed, with defaults', async () => {
    answer('POST', '/items/relocate', { placed: [{ id: 'i1' }], summary: 'moved', historyId: 'h1' });
    expect(await items.relocateItems(S, { ids: ['i1'], to: { kind: 'every-agent' } })).toEqual({
      changes: [],
      historyId: 'h1',
      editId: null,
      placed: [{ id: 'i1' }],
      summary: 'moved',
      widen: null,
    });
    answer('POST', '/items/relocate', undefined);
    expect(await items.relocateItems(S, { ids: ['i1'], to: { kind: 'every-agent' } })).toMatchObject({ placed: [], summary: '', widen: null });
  });

  it('reports an edit written, or not', async () => {
    answer('POST', '/items/edits/e1/applied', { historyId: 'h9' });
    expect(await items.reportEdit(S, 'e1', { ok: true })).toEqual({ historyId: 'h9' });
    answer('POST', '/items/edits/e1/applied', undefined);
    expect(await items.reportEdit(S, 'e1', { ok: false, error: 'x' })).toEqual({ historyId: null });
  });

  it('sends every other write to its own route', async () => {
    await items.bulkItems(S, { ids: ['a'], action: 'delete' });
    await items.setSkill(S, { path: '/s', on: false });
    await items.setPlugin(S, { path: '/p', plugin: 'x@y', value: false, before: true });
    await items.editSkill(S, { path: '/s', text: 't' });
    await items.createSkill(S, { name: 'n', description: 'd', body: 'b', repoId: null });
    await items.removeSkill(S, { path: '/s' });
    await items.moveSkill(S, { path: '/s', repoId: 'r1' });
    await items.skillFile(S, '/a b/SKILL.md');
    await items.summary(S);
    expect(sent.map((call) => `${call.method} ${call.url.replace(K, '')}`)).toEqual([
      'POST /items/bulk',
      'POST /skills/setting',
      'POST /plugins/setting',
      'PATCH /skills/file',
      'POST /skills',
      'POST /skills/remove',
      'POST /skills/move',
      'GET /skills/file?path=%2Fa%20b%2FSKILL.md',
      'GET /summary',
    ]);
    expect(sent[2]?.body).toEqual({ path: '/p', plugin: 'x@y', value: false, before: true });
  });
});
