import { describe, expect, it } from 'vitest';

import type { AgentContext } from '../../types/index.js';
import { registerTools } from '../../tools/index.js';

const EXPECTED_CARRIERS = ['harbor_get_knowledge', 'harbor_record_learning'];

/** Minimal `McpServer` stand-in that records what each tool registered. */
function collectRegisteredTools(): Map<string, Record<string, unknown>> {
  const tools = new Map<string, Record<string, unknown>>();
  const server = {
    tool: (name: string, ...rest: unknown[]) => {
      const schema = rest.find(
        (arg): arg is Record<string, unknown> =>
          typeof arg === 'object' &&
          arg !== null &&
          !Array.isArray(arg) &&
          Object.values(arg).every(
            (v) => typeof v === 'object' && v !== null && '_def' in v
          )
      );
      tools.set(name, schema ?? {});
      // What the SDK returns: recall sets its `_meta` through `update`.
      return { update: () => undefined };
    },
  } as unknown as Parameters<typeof registerTools>[0];

  const ctx: AgentContext = {
    agentId: 'agent_1',
    workspaceId: 'ws_1',
    agentName: 'test',
    profile: 'LOCAL',
    userId: 'user_1',
    // The one client offered `applied` (`offersAppliedArg`, lib/citation.ts).
    clientName: 'claude-code',
  };

  registerTools(server, ctx);
  return tools;
}

describe('the `applied` citation channel: registered carriers', () => {
  it('is declared by exactly the expected tools, and no others', () => {
    const tools = collectRegisteredTools();
    const carriers = [...tools.entries()]
      .filter(([, schema]) => 'applied' in schema)
      .map(([name]) => name)
      .sort();

    // The falsifier for the original defect: with only `record_learning` wired
    // this reads `['harbor_record_learning']` and fails loudly.
    expect(carriers).toEqual(EXPECTED_CARRIERS);
  });

  it('offers `noise` and `wrong` on every carrier, beside `applied`', () => {
    // the three answers ride together, so an agent with
    // no hook can say what it did not need and what is out of date wherever it
    // can say what it used.
    const tools = collectRegisteredTools();
    for (const name of EXPECTED_CARRIERS) {
      expect(tools.get(name)).toHaveProperty('noise');
      expect(tools.get(name)).toHaveProperty('wrong');
    }
  });

  it('registered more tools than it found carriers: the filter is real', () => {
    // Guard against the assertion above passing vacuously because the stub
    // captured nothing. Without this, a `server.tool` shape change turns the
    // whole file into a test that cannot fail.
    const tools = collectRegisteredTools();
    expect(tools.size).toBeGreaterThan(EXPECTED_CARRIERS.length);
  });

  it('does not put `applied` on revoke_learning', () => {
    const tools = collectRegisteredTools();
    expect(tools.get('harbor_revoke_learning')).toBeDefined();
    expect(tools.get('harbor_revoke_learning')).not.toHaveProperty('applied');
  });
});
