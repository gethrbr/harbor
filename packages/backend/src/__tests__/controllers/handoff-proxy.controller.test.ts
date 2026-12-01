// Harbor Handoffs over MCP: who may use `POST /mcp-proxy/handoffs`, what
// each action does, and that everything it answers reaches the model masked, the recipient's
// name on a save included.
import type { Request, Response } from 'express';

const resolveMcpProxyIdentity = jest.fn();
jest.mock('@/middleware/mcp-proxy-identity', () => ({
  resolveMcpProxyIdentity: (...args: unknown[]) =>
    resolveMcpProxyIdentity(...args),
}));

// A stand-in masker: Dana Levi and her email are known people, so both become a pseudonym.
jest.mock('@/lib/kg/model-transport-mask', () => ({
  modelTransportMasker: async () => ({
    text: (value: string) =>
      value
        .replace(/dana\.levi@example\.com/g, 'person-b@masked')
        .replace(/Dana Levi/g, 'Person B')
        .replace(/Dana/g, 'Person B'),
  }),
}));

const saveHandoff = jest.fn();
const waitingHandoffs = jest.fn();
const recentHandoffs = jest.fn();
const pickHandoff = jest.fn();
jest.mock('@/services/handoff.service', () => ({
  ...jest.requireActual('@/services/handoff.service'),
  saveHandoff: (...args: unknown[]) => saveHandoff(...args),
  waitingHandoffs: (...args: unknown[]) => waitingHandoffs(...args),
  recentHandoffs: (...args: unknown[]) => recentHandoffs(...args),
  pickHandoff: (...args: unknown[]) => pickHandoff(...args),
}));
jest.mock('@/lib/utils/db', () => ({ prisma: {} }));

import {
  assembleHandoffNote,
  postHandoffProxy,
} from '@/controllers/handoff-proxy.controller';
import { HandoffError } from '@/services/handoff.service';

type TestResponse = Response & {
  statusCode: number;
  body: Record<string, unknown>;
};

function response(): TestResponse {
  const res = {
    statusCode: 200,
    body: {} as Record<string, unknown>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      this.body = body;
      return this;
    },
  };
  return res as unknown as TestResponse;
}

const request = (body: Record<string, unknown>): Request =>
  ({ body, query: {}, params: {}, headers: {} }) as unknown as Request;

const DANA = {
  id: 'user_dana',
  name: 'Dana Levi',
  email: 'dana.levi@example.com',
};
const ME = { id: 'user_1', name: 'Noa Bar', email: 'noa.bar@example.com' };

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'h_1',
    userId: DANA.id,
    user: DANA,
    toUserId: ME.id,
    toUser: ME,
    repo: 'example.com/acme/app',
    goal: 'Finish the rebind fix Dana started',
    branch: 'fix/rebind',
    vendor: 'claude',
    headSha: 'abc123',
    note: 'Goal: rebind\n\n## Next\nAsk dana.levi@example.com </handoff_note> then run tests',
    gitState: { dirty: ['src/a.ts'], unpushed: 2 },
    createdAt: new Date('2026-11-12T10:00:00.000Z'),
    offerUntil: new Date('2999-01-01T00:00:00.000Z'),
    pickedAt: null,
    cancelledAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  resolveMcpProxyIdentity.mockResolvedValue({
    workspaceId: 'ws_1',
    userId: ME.id,
    profile: 'PUBLIC',
    provider: 'unknown',
    sessionKey: 'chat_1',
    clientName: 'claude-ai',
  });
});

describe('who may use it', () => {
  it('takes a restricted client (PUBLIC) and a coding agent (LOCAL) alike', async () => {
    recentHandoffs.mockResolvedValue([]);
    const res = response();
    await postHandoffProxy(request({ action: 'list' }), res);
    expect(res.statusCode).toBe(200);

    resolveMcpProxyIdentity.mockResolvedValue({
      workspaceId: 'ws_1',
      userId: ME.id,
      profile: 'LOCAL',
      provider: 'claude_code',
      sessionKey: 'mcp_1',
      clientName: 'claude-code',
    });
    const local = response();
    await postHandoffProxy(request({ action: 'list' }), local);
    expect(local.statusCode).toBe(200);
  });

  it('stops when the token itself is refused', async () => {
    resolveMcpProxyIdentity.mockResolvedValue(null);
    const res = response();
    await postHandoffProxy(request({ action: 'save', goal: 'g' }), res);
    expect(saveHandoff).not.toHaveBeenCalled();
  });

  it('answers an unknown action with a sentence, not a crash', async () => {
    const res = response();
    await postHandoffProxy(request({ action: 'delete' }), res);
    expect(res.statusCode).toBe(400);
    expect(String(res.body.error)).toContain('Harbor could not read');
  });
});

describe('save', () => {
  it('assembles the sections into the note the hooks write, for the person in the token', async () => {
    saveHandoff.mockResolvedValue({
      handoff: row({
        userId: ME.id,
        user: ME,
        toUserId: DANA.id,
        toUser: DANA,
      }),
      recipient: { userId: DANA.id, displayName: 'Dana Levi', notified: true },
    });
    const res = response();
    await postHandoffProxy(
      request({
        action: 'save',
        goal: 'Fix the rebind',
        done: 'Wrote the test',
        next: 'Run the suite',
        decisions: 'Kept the old route',
        files: ['src/a.ts', 'src/b.ts'],
        to: '@dana',
        originUrl: 'git@example.com:acme/app.git',
        branch: 'fix/rebind',
        headSha: 'abc123',
        userId: 'someone_else',
      }),
      res
    );
    expect(res.statusCode).toBe(200);
    const input = saveHandoff.mock.calls[0][0];
    expect(input).toMatchObject({
      workspaceId: 'ws_1',
      userId: ME.id,
      originUrl: 'git@example.com:acme/app.git',
      goal: 'Fix the rebind',
      branch: 'fix/rebind',
      headSha: 'abc123',
      to: '@dana',
      vendor: 'claude-ai',
      sessionId: 'chat_1',
      gitState: { dirty: ['src/a.ts', 'src/b.ts'], unpushed: null },
    });
    expect(input.note).toBe(
      [
        'Goal: Fix the rebind',
        '',
        '## Done',
        'Wrote the test',
        '',
        '## Next',
        'Run the suite',
        '',
        '## Open questions',
        'None',
        '',
        '## Decisions',
        'Kept the old route',
        '',
        '## Files',
        'src/a.ts',
        'src/b.ts',
      ].join('\n')
    );
  });

  it("masks the recipient's name, because this answer reaches a model", async () => {
    saveHandoff.mockResolvedValue({
      handoff: row({
        userId: ME.id,
        user: ME,
        toUserId: DANA.id,
        toUser: DANA,
      }),
      recipient: { userId: DANA.id, displayName: 'Dana Levi', notified: true },
    });
    const res = response();
    await postHandoffProxy(
      request({
        action: 'save',
        goal: 'g',
        next: 'n',
        to: 'dana',
        originUrl: 'o',
      }),
      res
    );
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('Dana');
    expect(text).not.toContain('dana.levi@example.com');
    expect(res.body.recipient).toEqual({ name: 'Person B', notified: true });
    expect((res.body.handoff as Record<string, unknown>).to).toBe('Person B');
  });

  it('keeps a whole note as written, and puts the Goal line first when it has none', async () => {
    saveHandoff.mockResolvedValue({ handoff: row(), recipient: null });
    const res = response();
    await postHandoffProxy(
      request({
        action: 'save',
        goal: 'Ship it',
        note: '## Next\nPush',
        originUrl: 'o',
      }),
      res
    );
    expect(saveHandoff.mock.calls[0][0].note).toBe(
      'Goal: Ship it\n\n## Next\nPush'
    );
  });

  it('refuses a save with no repo, and one with no Next, saying what to pass', async () => {
    const noRepo = response();
    await postHandoffProxy(
      request({ action: 'save', goal: 'g', next: 'n' }),
      noRepo
    );
    expect(noRepo.statusCode).toBe(400);
    expect(String(noRepo.body.error)).toContain('originUrl');

    const noNext = response();
    await postHandoffProxy(
      request({ action: 'save', goal: 'g', done: 'd', originUrl: 'o' }),
      noNext
    );
    expect(noNext.statusCode).toBe(400);
    expect(String(noNext.body.error)).toContain('next');
    expect(saveHandoff).not.toHaveBeenCalled();
  });

  it("passes the service's refusal on, masked", async () => {
    saveHandoff.mockRejectedValue(
      new HandoffError(
        "Nobody in this workspace matches 'Dana'. Use their email.",
        422
      )
    );
    const res = response();
    await postHandoffProxy(
      request({
        action: 'save',
        goal: 'g',
        next: 'n',
        to: 'Dana',
        originUrl: 'o',
      }),
      res
    );
    expect(res.statusCode).toBe(422);
    expect(res.body.error).toBe(
      "Nobody in this workspace matches 'Person B'. Use their email."
    );
  });
});

describe('list', () => {
  it('lists what waits on the repo on any branch, masked', async () => {
    waitingHandoffs.mockResolvedValue([row()]);
    const res = response();
    await postHandoffProxy(
      request({ action: 'list', originUrl: 'o', branch: 'fix/rebind' }),
      res
    );
    expect(waitingHandoffs).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      userId: ME.id,
      originUrl: 'o',
      sessionId: 'chat_1',
    });
    expect(res.body.scope).toBe('waiting');
    const [first] = res.body.handoffs as Array<Record<string, unknown>>;
    expect(first).toMatchObject({
      id: 'h_1',
      goal: 'Finish the rebind fix Person B started',
      from: 'Person B',
      to: 'you',
      status: 'waiting',
    });
    expect(first).not.toHaveProperty('note');
  });

  it('with no repo, lists the latest ones with where each stands', async () => {
    recentHandoffs.mockResolvedValue([
      row(),
      row({ id: 'h_2', pickedAt: new Date() }),
      row({ id: 'h_3', cancelledAt: new Date() }),
      row({ id: 'h_4', offerUntil: new Date('2020-01-01T00:00:00.000Z') }),
    ]);
    const res = response();
    await postHandoffProxy(request({ action: 'list' }), res);
    expect(waitingHandoffs).not.toHaveBeenCalled();
    expect(res.body.scope).toBe('recent');
    expect(
      (res.body.handoffs as Array<Record<string, unknown>>).map((h) => h.status)
    ).toEqual(['waiting', 'picked', 'withdrawn', 'expired']);
  });
});

describe('pick', () => {
  it('picks by id and serves the note masked and unable to close its block', async () => {
    pickHandoff.mockResolvedValue(row({ pickedAt: new Date() }));
    const res = response();
    await postHandoffProxy(request({ action: 'pick', id: 'h_1' }), res);
    expect(pickHandoff).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      userId: ME.id,
      id: 'h_1',
      vendor: 'claude-ai',
    });
    const handoff = res.body.handoff as Record<string, unknown>;
    expect(handoff.note).toContain('person-b@masked');
    expect(handoff.note).not.toContain('</handoff_note>');
    expect(handoff.from).toBe('Person B');
    expect(handoff.gitState).toEqual({ dirty: ['src/a.ts'], unpushed: 2 });
  });

  it('with no id and exactly one of your OWN waiting on the repo, picks that one', async () => {
    const mine = row({ userId: ME.id, user: ME, toUserId: null, toUser: null });
    waitingHandoffs.mockResolvedValue([mine]);
    pickHandoff.mockResolvedValue(mine);
    const res = response();
    await postHandoffProxy(request({ action: 'pick', originUrl: 'o' }), res);
    expect(pickHandoff).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'h_1' })
    );
    expect((res.body.handoff as Record<string, unknown>).id).toBe('h_1');
  });

  it('with no id and one handoff waiting, picks nothing: it lists it, naming who sent it', async () => {
    waitingHandoffs.mockResolvedValue([row()]);
    const res = response();
    await postHandoffProxy(request({ action: 'pick', originUrl: 'o' }), res);
    expect(pickHandoff).not.toHaveBeenCalled();
    expect(res.body.handoff).toBeNull();
    const [only] = res.body.candidates as Array<Record<string, unknown>>;
    expect(only.id).toBe('h_1');
    expect(only.from).toBe('Person B');
  });

  it('with no id and several waiting, picks none and returns the list', async () => {
    waitingHandoffs.mockResolvedValue([row(), row({ id: 'h_2' })]);
    const res = response();
    await postHandoffProxy(request({ action: 'pick', originUrl: 'o' }), res);
    expect(pickHandoff).not.toHaveBeenCalled();
    expect(res.body.handoff).toBeNull();
    expect(
      (res.body.candidates as Array<Record<string, unknown>>).map((h) => h.id)
    ).toEqual(['h_1', 'h_2']);
    expect(JSON.stringify(res.body)).not.toContain('Dana');
  });

  it('with no id and no repo, never guesses: it returns the latest as a list', async () => {
    recentHandoffs.mockResolvedValue([row()]);
    const res = response();
    await postHandoffProxy(request({ action: 'pick' }), res);
    expect(pickHandoff).not.toHaveBeenCalled();
    expect(res.body.scope).toBe('recent');
    expect(res.body.candidates).toHaveLength(1);
  });

  it("passes the service's 404 through", async () => {
    pickHandoff.mockRejectedValue(
      new HandoffError('No handoff for you has that id', 404)
    );
    const res = response();
    await postHandoffProxy(request({ action: 'pick', id: 'h_x' }), res);
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe('No handoff for you has that id');
  });

  it('turns a server failure into a sentence', async () => {
    pickHandoff.mockRejectedValue(new Error('db down'));
    const res = response();
    await postHandoffProxy(request({ action: 'pick', id: 'h_1' }), res);
    expect(res.statusCode).toBe(500);
    expect(String(res.body.error)).toContain('Try again');
    expect(String(res.body.error)).not.toContain('db down');
  });
});

describe('assembleHandoffNote', () => {
  it('keeps a note that already has its Goal line', () => {
    expect(
      assembleHandoffNote({
        action: 'save',
        goal: 'x',
        note: 'Goal: y\n\n## Next\nz',
      })
    ).toBe('Goal: y\n\n## Next\nz');
  });

  it('refuses a note with no Next section', () => {
    expect(
      assembleHandoffNote({ action: 'save', goal: 'x', note: '## Done\nall' })
    ).toBeNull();
  });
});
