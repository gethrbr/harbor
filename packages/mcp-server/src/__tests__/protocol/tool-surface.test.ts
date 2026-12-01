import { describe, it, expect } from 'vitest';
import { connectTestClient } from '../harness.js';
import { createTestContext } from '../helpers.js';
import { READ_ONLY_ANNOTATIONS } from '../../lib/tool-annotations.js';

const LOCAL_TOOLS = [
  'harbor_get_knowledge',
  'harbor_handoff',
  'harbor_record_learning',
  'harbor_revoke_learning',
  'harbor_save_how_to',
];

/** Spelled as its own list, not as a filter of the one above, so moving a tool
 *  across the profile axis edits a list rather than a `.filter()`. */
const PUBLIC_TOOLS = [
  'harbor_get_knowledge',
  'harbor_handoff',
  'harbor_record_learning',
  'harbor_save_how_to',
];

/** Tools verified write-free and therefore safe for a client to auto-approve. */
const READ_ONLY_TOOLS = ['harbor_get_knowledge'];

/** Writes. Annotated `readOnlyHint: false`, so a client never auto-approves them as reads. */
const WRITE_TOOLS = [
  'harbor_handoff',
  'harbor_record_learning',
  'harbor_revoke_learning',
  'harbor_save_how_to',
];

async function listToolNames(profile: 'LOCAL' | 'PUBLIC'): Promise<string[]> {
  const { client, close } = await connectTestClient(createTestContext({ profile }));
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => t.name).sort();
  } finally {
    await close();
  }
}

/** Every string a client reads off one tool: its description and each argument's. */
function toolText(tool: { description?: string; inputSchema: unknown }): string[] {
  const texts = [tool.description ?? ''];
  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'description' && typeof value === 'string') texts.push(value);
      else walk(value);
    }
  };
  walk(tool.inputSchema);
  return texts;
}

const ORDER_TO_THE_MODEL =
  /\b(never|always|must|should|omit|call it|do not|don't|before you|before starting|proactively|try again)\b/i;

describe('what a plain client reads (isPlainClient)', () => {
  const chat = createTestContext({ profile: 'PUBLIC', provider: 'unknown' });

  it('no tool text gives the model an order or names another tool', async () => {
    const { client, close } = await connectTestClient(chat);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(PUBLIC_TOOLS);
      for (const tool of tools) {
        for (const text of toolText(tool)) {
          expect(text, tool.name).not.toMatch(ORDER_TO_THE_MODEL);
          expect(text, tool.name).not.toMatch(/harbor_[a-z]/);
          expect(text, tool.name).not.toMatch(/\brepo\b/i);
        }
      }
    } finally {
      await close();
    }
  });

  it('asks for nothing a chat has no use for', async () => {
    const { client, close } = await connectTestClient(chat);
    try {
      const { tools } = await client.listTools();
      const args = (name: string): string[] =>
        Object.keys(
          (tools.find((t) => t.name === name)?.inputSchema as { properties: object }).properties
        );

      expect(args('harbor_get_knowledge')).not.toContain('originUrl');
      expect(args('harbor_save_how_to')).not.toContain('originUrl');
      for (const gone of ['evidence', 'statedBy', 'replaces']) {
        expect(args('harbor_record_learning')).not.toContain(gone);
      }
    } finally {
      await close();
    }
  });

  it('is never offered a citation argument, whatever the client calls itself', async () => {
    // The label is the client's own word. An `unknown` bearer naming itself
    // `claude-code` still has no hook reading its answers.
    const { client, close } = await connectTestClient(
      createTestContext({ profile: 'PUBLIC', provider: 'unknown', clientName: 'claude-code' })
    );
    try {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/"(applied|noise|wrong)"/);
      }
    } finally {
      await close();
    }
  });

  it('a handshake says what the server is and nothing about how to behave', async () => {
    const { client, close } = await connectTestClient(chat);
    try {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('harbor_get_knowledge');
      expect(instructions).not.toContain('harbor_revoke_learning');
      expect(instructions).not.toMatch(ORDER_TO_THE_MODEL);
      expect(instructions).not.toMatch(/\brepo\b/i);
    } finally {
      await close();
    }
  });

});

describe('tools/list: the served surface', () => {
  it('LOCAL serves exactly the five KG tools', async () => {
    expect(await listToolNames('LOCAL')).toEqual(LOCAL_TOOLS);
  });

  it('PUBLIC serves four: the backend refuses revoke_learning on this profile', async () => {
    const names = await listToolNames('PUBLIC');
    expect(names).toEqual(PUBLIC_TOOLS);
    expect(names).not.toContain('harbor_revoke_learning');
  });

  it('PUBLIC keeps record_learning: its writes land staged, not live', async () => {
    expect(await listToolNames('PUBLIC')).toContain('harbor_record_learning');
  });

  it('serves no tool outside the KG-only surface', async () => {
    const local = await listToolNames('LOCAL');
    expect(local).toHaveLength(5);
    for (const name of local) expect(name.startsWith('harbor_')).toBe(true);
  });

  it('tells the model recall is a search it may run at any point', async () => {
    const { client, close } = await connectTestClient(createTestContext());
    try {
      const { tools } = await client.listTools();
      const recall = tools.find((t) => t.name === 'harbor_get_knowledge');
      expect(recall?.description).toContain('AT ANY POINT');
      expect(recall?.description).toContain('as many times as you need');
      expect(recall?.description?.toLowerCase()).toContain('search');
    } finally {
      await close();
    }
  });

  // Claude Code defers MCP tools behind a search
  // step unless a tool asks to load upfront. Recall asks; the writes do not,
  // since each upfront tool spends context on every turn.
  it('asks Claude Code to load recall upfront, and only recall', async () => {
    const { client, close } = await connectTestClient(createTestContext());
    try {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        const upfront = tool._meta?.['anthropic/alwaysLoad'] === true;
        expect(upfront, tool.name).toBe(tool.name === 'harbor_get_knowledge');
      }
    } finally {
      await close();
    }
  });

  it('tells the model a recorded learning can go live at once, not only wait for review', async () => {
    const { client, close } = await connectTestClient(createTestContext());
    try {
      const { tools } = await client.listTools();
      const record = tools.find((t) => t.name === 'harbor_record_learning');
      expect(record?.description).toContain('/review');
      expect(record?.description).toContain('at once');
      expect(record?.description).not.toContain('not a live rule');
    } finally {
      await close();
    }
  });

  it.each([
    ['claude-code', true],
    ['codex-mcp-client', false],
    ['openai-mcp', false],
    [undefined, false],
  ] as const)('offers `applied` to client %s: %s', async (clientName, offered) => {
    const { client, close } = await connectTestClient(createTestContext({ clientName }));
    try {
      const { tools } = await client.listTools();
      for (const name of ['harbor_get_knowledge', 'harbor_record_learning']) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, `${name} should be served`).toBeDefined();
        expect('applied' in (tool?.inputSchema.properties ?? {}), `${name} applied`).toBe(offered);
      }
    } finally {
      await close();
    }
  });

  it('gives every tool a non-empty description and an object input schema', async () => {
    const { client, close } = await connectTestClient(createTestContext());
    try {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        expect(tool.description, `${tool.name} description`).toBeTruthy();
        expect(tool.inputSchema.type, `${tool.name} schema type`).toBe('object');
      }
    } finally {
      await close();
    }
  });
});

describe('tools/list: annotations reach the client', () => {
  it('marks the read-only tool with the shared annotation set', async () => {
    const { client, close } = await connectTestClient(createTestContext());
    try {
      const { tools } = await client.listTools();
      for (const name of READ_ONLY_TOOLS) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, `${name} should be served`).toBeDefined();
        expect(tool?.annotations, `${name} annotations`).toMatchObject(
          READ_ONLY_ANNOTATIONS as Record<string, unknown>,
        );
      }
    } finally {
      await close();
    }
  });

  it('marks the write tools as writes', async () => {
    const { client, close } = await connectTestClient(createTestContext());
    try {
      const { tools } = await client.listTools();
      for (const name of WRITE_TOOLS) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, `${name} should be served`).toBeDefined();
        expect(tool?.annotations?.readOnlyHint, `${name} readOnlyHint`).toBe(false);
      }
    } finally {
      await close();
    }
  });

  it.each(['LOCAL', 'PUBLIC'] as const)(
    'every %s tool states readOnlyHint, destructiveHint and openWorldHint',
    async (profile) => {
      const { client, close } = await connectTestClient(createTestContext({ profile }));
      try {
        const { tools } = await client.listTools();
        expect(tools.length).toBeGreaterThan(0);
        for (const tool of tools) {
          for (const hint of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
            expect(typeof tool.annotations?.[hint], `${tool.name} ${hint}`).toBe('boolean');
          }
        }
      } finally {
        await close();
      }
    },
  );

  it.each(['LOCAL', 'PUBLIC'] as const)('every %s tool has a title', async (profile) => {
    const { client, close } = await connectTestClient(createTestContext({ profile }));
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.annotations?.title, `${tool.name} title`).toMatch(/\S/);
      }
    } finally {
      await close();
    }
  });
});
