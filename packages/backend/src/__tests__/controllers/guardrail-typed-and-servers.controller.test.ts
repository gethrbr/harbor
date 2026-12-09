// The two guardrail doors the page and `harbor guardrails` share: a rule from
// a typed command (create and edit), and the approved MCP servers list.
import type { Response } from 'express';

import type { AuthRequest } from '@/lib/types/auth';

const list = jest.fn();
const create = jest.fn();
const update = jest.fn();
const getById = jest.fn();
const listFires = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getGuardrailService: () => ({ list, create, update, getById, listFires }),
  },
}));
jest.mock('@/lib/authz/knowledge-scope', () => ({
  visibleSpaceIds: jest.fn().mockResolvedValue(['s1']),
}));

import {
  createGuardrail,
  editApprovedServers,
  getApprovedServers,
  updateGuardrail,
} from '@/controllers/guardrail.controller';

interface Answer {
  status: number;
  body: unknown;
  error: unknown;
}

/** Runs a handler until it answers or passes an error on. */
async function run(
  handler: (
    req: AuthRequest,
    res: Response,
    next: (e?: unknown) => void
  ) => unknown,
  req: Partial<AuthRequest>
): Promise<Answer> {
  const answer: Answer = { status: 200, body: undefined, error: undefined };
  await new Promise<void>((resolve) => {
    const res = {
      status(code: number) {
        answer.status = code;
        return this;
      },
      json(body: unknown) {
        answer.body = body;
        resolve();
        return this;
      },
    } as unknown as Response;
    const next = (e?: unknown): void => {
      answer.error = e;
      resolve();
    };
    handler({ user: { id: 'u1' }, ...req } as AuthRequest, res, next);
  });
  return answer;
}

const params = { workspaceId: 'w1' };

beforeEach(() => {
  jest.clearAllMocks();
  listFires.mockResolvedValue([]);
});

describe('a rule from a typed command', () => {
  it('create reads the command into a matcher on the server', async () => {
    create.mockResolvedValue({ id: 'g1' });
    await run(createGuardrail, {
      params,
      body: {
        title: 'No force push',
        origin: 'AUTHORED',
        command: 'git push --force',
      },
    });
    expect(create).toHaveBeenCalledWith('w1', 'u1', {
      title: 'No force push',
      origin: 'AUTHORED',
      matcher: {
        id: 'knowledge-git-push---force',
        program: 'git',
        argv: ['push'],
        flags: ['--force'],
      },
    });
  });

  it('an edit keeps the rule its own id, so its fires stay counted', async () => {
    getById.mockResolvedValue({
      id: 'g1',
      matcher: { id: 'git-push-force', program: 'git' },
    });
    update.mockResolvedValue({ id: 'g1' });
    await run(updateGuardrail, {
      params: { ...params, guardrailId: 'g1' },
      body: { command: 'git push -f' },
    });
    expect(update).toHaveBeenCalledWith('g1', 'w1', {
      matcher: {
        id: 'git-push-force',
        program: 'git',
        argv: ['push'],
        flags: ['-f'],
      },
    });
  });

  it('refuses to type a command over the approved servers list', async () => {
    getById.mockResolvedValue({
      id: 'g9',
      matcher: { id: 'mcp-approved-servers', mcpApproved: [] },
    });
    const answer = await run(updateGuardrail, {
      params: { ...params, guardrailId: 'g9' },
      body: { command: 'git push' },
    });
    expect(update).not.toHaveBeenCalled();
    expect(String(answer.error)).toMatch(/approved MCP servers list/);
  });
});

describe('approved MCP servers', () => {
  const listRow = {
    id: 'g9',
    mode: 'OBSERVE',
    matcher: { id: 'mcp-approved-servers', mcpApproved: ['mcp.linear.app'] },
  };

  it('reads the list and the servers its fires name off it', async () => {
    list.mockResolvedValue([
      { id: 'g1', matcher: { id: 'git', program: 'git' } },
      listRow,
    ]);
    listFires.mockResolvedValue([
      {
        program: 'mcp.notion.com',
        mode: 'BLOCK',
        firedAt: new Date('2026-12-02T10:00:00Z'),
      },
    ]);
    const answer = await run(getApprovedServers, { params });
    expect(listFires).toHaveBeenCalledWith('w1', {
      candidateKey: 'mcp-approved-servers',
      limit: 500,
      readableSpaceIds: ['s1'],
    });
    expect(answer.body).toEqual({
      success: true,
      data: {
        guardrail: listRow,
        servers: ['mcp.linear.app'],
        offList: [
          {
            name: 'mcp.notion.com',
            stopped: 1,
            counted: 0,
            lastAt: '2026-12-02T10:00:00.000Z',
            approvable: true,
          },
        ],
      },
    });
  });

  it('the first server allowed makes the list, in Observe', async () => {
    list.mockResolvedValue([]);
    await run(editApprovedServers, { params, body: { add: 'mcp.linear.app' } });
    expect(create).toHaveBeenCalledWith('w1', 'u1', {
      title: 'Only approved MCP servers run',
      matcher: { id: 'mcp-approved-servers', mcpApproved: ['mcp.linear.app'] },
      origin: 'AUTHORED',
    });
  });

  it('adds to and removes from the list it already has, keeping its id', async () => {
    list.mockResolvedValue([listRow]);
    await run(editApprovedServers, { params, body: { add: 'mcp.notion.com' } });
    expect(update).toHaveBeenLastCalledWith('g9', 'w1', {
      matcher: {
        id: 'mcp-approved-servers',
        mcpApproved: ['mcp.linear.app', 'mcp.notion.com'],
      },
    });
    await run(editApprovedServers, {
      params,
      body: { remove: 'MCP.linear.app' },
    });
    expect(update).toHaveBeenLastCalledWith('g9', 'w1', {
      matcher: { id: 'mcp-approved-servers', mcpApproved: [] },
    });
  });

  it('refuses a duplicate, a hidden name, and removing what is not there', async () => {
    list.mockResolvedValue([listRow]);
    const dup = await run(editApprovedServers, {
      params,
      body: { add: 'mcp.linear.app' },
    });
    expect(String(dup.error)).toMatch(/already on the list/);
    const hidden = await run(editApprovedServers, {
      params,
      body: { add: 'node …/x.js' },
    });
    expect(String(hidden.error)).toMatch(/hides part/);
    const missing = await run(editApprovedServers, {
      params,
      body: { remove: 'mcp.x.com' },
    });
    expect(String(missing.error)).toMatch(/not on the approved servers list/);
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
