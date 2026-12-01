import { describe, expect, it, vi } from 'vitest';

const WRITE_METHODS = [
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
] as const;

/** Every write the stub saw, as `model.method`. */
const writesSeen: string[] = [];

const STUB_ROW = {
  id: 'row-1',
  workspaceId: 'ws-1',
  spaceId: 'proj-1',
  content: 'stub content',
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function makePrismaStub(): unknown {
  return new Proxy(
    {},
    {
      get: (_t, model: string) => {
        if (model === 'then') return undefined;
        if (model === '$transaction') {
          return (fn: (tx: unknown) => unknown) =>
            typeof fn === 'function' ? fn(makePrismaStub()) : Promise.resolve([]);
        }
        return new Proxy(
          {},
          {
            get: (_t2, method: string) => {
              if (method === 'then') return undefined;
              return vi.fn(async () => {
                if ((WRITE_METHODS as readonly string[]).includes(method)) {
                  writesSeen.push(`${model}.${method}`);
                  return { id: 'stub', count: 0 };
                }
                if (method === 'count') return 0;
                if (method === 'findMany') return [];
                if (method === 'findFirst' || method === 'findUnique') {
                  return STUB_ROW;
                }
                return null;
              });
            },
          }
        );
      },
    }
  );
}

vi.mock('../../lib/prisma.js', () => ({ prisma: makePrismaStub() }));

// Keep the network out of a unit test: the proxy-backed tools would otherwise
// try to reach API_URL. They are read-only by contract and irrelevant here.
vi.stubGlobal(
  'fetch',
  vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ success: true, context: '' }),
  }))
);

import { registerTools } from '../../tools/index.js';
import type { AgentContext } from '../../types/index.js';

interface CapturedTool {
  name: string;
  annotations?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

function captureTools(ctx: AgentContext): CapturedTool[] {
  const tools: CapturedTool[] = [];
  const stub = {
    // Returns what the SDK returns: recall sets its `_meta` through `update`.
    tool: (...args: unknown[]): { update: () => void } => {
      const name = args[0] as string;
      const handler = args[args.length - 1] as CapturedTool['handler'];
      const annotations = args
        .slice(2, -1)
        .find(
          (a): a is Record<string, unknown> =>
            typeof a === 'object' && a !== null && 'readOnlyHint' in a
        );
      tools.push({ name, annotations, handler });
      return { update: () => undefined };
    },
  };
  registerTools(stub as never, ctx);
  return tools;
}

const ctx: AgentContext = {
  agentId: 'agent-1',
  workspaceId: 'ws-1',
  agentName: 'Annotation Probe',
  profile: 'LOCAL',
  // agentId !== userId: the shape under which the activity writes actually
  // fire. With a user-scoped token they are skipped and this test would pass
  // for the wrong reason.
  userId: 'user-1',
};

/** Arguments that satisfy each read tool's schema well enough to reach its body. */
const ARGS: Record<string, Record<string, unknown>> = {
  harbor_get_knowledge: { taskContext: 'probe' },
};

describe('readOnlyHint is a promise, not a label', () => {
  it('no tool annotated readOnlyHint:true performs a write', async () => {
    const tools = captureTools(ctx);
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true);

    // Guard against the test passing because nothing was annotated at all.
    expect(readOnly.length).toBeGreaterThan(0);

    for (const tool of readOnly) {
      writesSeen.length = 0;
      await tool.handler(ARGS[tool.name] ?? {}).catch(() => undefined);
      expect(
        writesSeen,
        `${tool.name} declares readOnlyHint:true but wrote ${writesSeen.join(', ')}`
      ).toEqual([]);
    }
  });

  it('a tool annotated readOnlyHint:true does not claim to be idempotent while appending', () => {
    const tools = captureTools(ctx);
    for (const tool of tools) {
      if (tool.annotations?.readOnlyHint === false) {
        expect(
          tool.annotations.idempotentHint,
          `${tool.name} is not read-only, so it must not claim idempotence`
        ).not.toBe(true);
      }
    }
  });

  it('the mutating tools declare explicit write annotations', () => {
    const tools = captureTools(ctx);
    const MUTATING: Record<string, { destructiveHint: boolean }> = {
      harbor_record_learning: { destructiveHint: false },
      harbor_revoke_learning: { destructiveHint: true },
      harbor_save_how_to: { destructiveHint: false },
      harbor_handoff: { destructiveHint: false },
    };
    for (const [name, { destructiveHint }] of Object.entries(MUTATING)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} is not registered`).toBeDefined();
      expect(tool?.annotations, `${name} annotations`).toEqual({
        readOnlyHint: false,
        destructiveHint,
        openWorldHint: false,
        title: expect.any(String),
      });
    }
  });
});

describe('the tool set does not depend on caller identity', () => {
  const EVERY_TOOL = [
    'harbor_get_knowledge',
    'harbor_handoff',
    'harbor_record_learning',
    'harbor_revoke_learning',
    'harbor_save_how_to',
  ];

  it('a context carrying no role resolves every tool', () => {
    const names = captureTools(ctx).map((t) => t.name);
    expect(names.sort()).toEqual([...EVERY_TOOL].sort());
  });

  it('a user-scoped context resolves the same set', () => {
    const userScoped: AgentContext = { ...ctx, userId: ctx.agentId };
    expect(captureTools(userScoped).map((t) => t.name).sort()).toEqual(
      [...EVERY_TOOL].sort()
    );
  });
});
