import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AgentContext } from '../types/index.js';
import type { McpProfile } from '../auth/mcp-profile.js';
import { registerGetKnowledge } from './get-knowledge.js';
import { registerRecordLearning } from './record-learning.js';
import { registerRevokeLearning } from './revoke-learning.js';
import { registerSaveHowTo } from './save-how-to.js';
import { registerHandoff } from './handoff.js';

type RegisterTool = (server: McpServer, ctx: AgentContext) => void;

/**
 * The tool allowlist, keyed by the connection's {@link McpProfile}. A tool not in
 * the caller's list is never registered, so no injected text can make the model
 * call it. This is a menu for the model, not access control: the backend is the
 * gate (its public-profile policy, and the profile checks in `mcp-proxy.controller`), and the
 * `/session-learnings/*` routes accept any valid MCP bearer directly.
 * The server is knowledge-graph only: recall and write-back, nothing that reaches
 * into Slack, Drive or Notion. `registry.test.ts` pins the surface.
 */
/**
 * What a PUBLIC bearer can do: one read and writes that land staged.
 *
 * `harbor_revoke_learning` is not here because the backend refuses PUBLIC with a
 * 403 (pinned by `security/mcp-profile.test.ts`): a third party's client may
 * record but never retire a rule unattended. A person takes a record back in the
 * Harbor web app, and the record reply says so. This list decides what a model
 * sees; the backend's public-profile policy is the gate.
 */
const PUBLIC_TOOLS: readonly string[] = [
  'harbor_get_knowledge',
  // On the public surface deliberately: its writes land staged behind
  // `/context/review`, not in the graph. A test pins it.
  'harbor_record_learning',
  // On PUBLIC for record_learning's reason: writing down how the work is done is
  // what this surface is for. The backend holds a save that adds a link, an
  // install, a risky shell command or a secret for a person; agents keep the
  // previous version until then.
  'harbor_save_how_to',
  // A client with no hook has this tool as its only way to save or pick a
  // handoff. A handoff is status, not knowledge: it never becomes a learning.
  // The backend takes a person's own PUBLIC bearer.
  'harbor_handoff',
];

/**
 * The place a destructive tool is withheld from a bearer held by a third party's
 * infrastructure. `registry.test.ts` pins that PUBLIC never gains a tool LOCAL lacks.
 */
const PROFILE_TOOLS: Record<McpProfile, readonly string[]> = {
  PUBLIC: PUBLIC_TOOLS,
  LOCAL: [...PUBLIC_TOOLS, 'harbor_revoke_learning'],
};

/**
 * Every tool this server can register. `__tests__/tools/registry.test.ts` pins
 * these five exactly, so adding one is a deliberate test change.
 */
const TOOL_REGISTRY: Record<string, RegisterTool> = {
  harbor_get_knowledge: registerGetKnowledge,
  harbor_record_learning: registerRecordLearning,
  harbor_revoke_learning: registerRevokeLearning,
  harbor_save_how_to: registerSaveHowTo,
  harbor_handoff: registerHandoff,
};


export function registerTools(server: McpServer, ctx: AgentContext): void {
  // `ctx.profile` is required on AgentContext, so there is no `?? 'LOCAL'` here
  // and there must never be one: a caller that cannot say which surface it is
  // fails to compile rather than silently getting the wide one.
  const allowed = new Set(PROFILE_TOOLS[ctx.profile]);
  const registry = TOOL_REGISTRY;

  for (const [toolName, registerFn] of Object.entries(registry)) {
    if (!allowed.has(toolName)) continue;
    registerFn(server, ctx);
  }
}
