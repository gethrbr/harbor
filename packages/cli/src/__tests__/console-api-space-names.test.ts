// A Space was called a project until 0.7.0. The console commands send the new
// names (`/spaces`, `spaceIds`) and read a Space id under either name, so they
// work against a server from before the rename as well as after it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addRule,
  deleteSpace,
  getHowTo,
  listGuardrails,
  listHowTos,
  listKnowledge,
  listReviewItems,
  renameSpace,
  type Session,
} from '../console-api.js';

const S: Session = { apiUrl: 'https://api.test/v1', token: 't', workspaceId: 'ws_1', webUrl: 'https://app.test' };
const SHOP = { id: 'p_shop', name: 'Shop' };

interface Call {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

let calls: Call[];
let answer: (url: string) => unknown;

beforeEach(() => {
  calls = [];
  answer = () => ({ success: true, data: [] });
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(answer(url)), { status: 200, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('what the console sends', () => {
  it('renames and deletes a Space on /spaces', async () => {
    await renameSpace(S, SHOP, 'Store');
    await deleteSpace(S, SHOP);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['PUT', 'https://api.test/v1/spaces/p_shop'],
      ['DELETE', 'https://api.test/v1/spaces/p_shop'],
    ]);
  });

  it('files a rule in a Space as spaceIds', async () => {
    answer = () => ({ success: true, data: { id: 'c1', body: 'x', status: 'ACTIVE', spaceId: 'p_shop', scopeLevel: 'PROJECT', createdAt: '' } });
    const row = await addRule(S, 'x', SHOP);
    expect(calls[0]?.body).toMatchObject({ scopeLevel: 'PROJECT', spaceIds: ['p_shop'] });
    expect(calls[0]?.body).not.toHaveProperty('projectIds');
    expect(row.spaceId).toBe('p_shop');
  });
});

describe('what the console reads from a server before 0.7.0', () => {
  it('takes projectId as the Space on every list', async () => {
    answer = (url) => {
      if (url.includes('recommendations')) {
        return { success: true, data: [{ id: 'r1', type: 'CONVENTION', body: 'b', projectId: 'p_shop', createdAt: '' }] };
      }
      if (url.includes('conventions')) {
        return { success: true, data: [{ id: 'c1', body: 'b', status: 'ACTIVE', projectId: 'p_shop', scopeLevel: 'PROJECT', createdAt: '' }] };
      }
      if (url.includes('memories')) {
        return { success: true, data: [{ id: 'm1', name: '', content: 'c', status: 'ACTIVE', projectId: 'p_shop', scopeLevel: 'PROJECT', createdAt: '' }] };
      }
      if (url.endsWith('/how-tos/h1')) {
        return { success: true, data: { id: 'h1', title: 't', projectId: 'p_shop', body: '', revisions: [] } };
      }
      if (url.includes('how-tos')) return { success: true, data: [{ id: 'h1', title: 't', projectId: 'p_shop' }] };
      if (url.includes('guardrails')) return { success: true, data: [{ id: 'g1', title: 't', projectId: 'p_shop', matcher: { id: 'm' } }] };
      return { success: true, data: [] };
    };

    expect((await listReviewItems(S))[0]?.spaceId).toBe('p_shop');
    expect((await listKnowledge(S, 'ACTIVE')).map((r) => r.spaceId)).toEqual(['p_shop', 'p_shop']);
    expect((await listHowTos(S))[0]?.spaceId).toBe('p_shop');
    expect((await getHowTo(S, 'h1')).spaceId).toBe('p_shop');
    expect((await listGuardrails(S))[0]?.spaceId).toBe('p_shop');
  });

  it('prefers spaceId when a server sends both names', async () => {
    answer = () => ({ success: true, data: [{ id: 'g1', title: 't', spaceId: 'p_new', projectId: 'p_new', matcher: { id: 'm' } }] });
    expect((await listGuardrails(S))[0]?.spaceId).toBe('p_new');
  });

  it('reads a row with neither name as workspace-wide', async () => {
    answer = () => ({ success: true, data: [{ id: 'g1', title: 't', matcher: { id: 'm' } }] });
    expect((await listGuardrails(S))[0]?.spaceId).toBeNull();
  });
});
