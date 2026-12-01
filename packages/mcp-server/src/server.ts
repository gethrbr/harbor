import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools/index.js';
import { isPlainClient } from './auth/mcp-profile.js';
import type { AgentContext } from './types/index.js';

/**
 * Capture discipline. Is the full `record_learning` "operating contract"
 * active? On by default; `KG_CAPTURE_CONTRACT_ENABLED=false` turns it off. Read
 * per call (instructions are rebuilt per MCP connection) so a flip takes effect
 * on the next connection without a code deploy.
 */
function captureContractEnabled(): boolean {
  return process.env.KG_CAPTURE_CONTRACT_ENABLED !== 'false';
}

/**
 * The client truncates the instructions blob at 2,048 characters, so the budget is
 * a hard limit: anything past it never reaches the model. `server.test.ts` pins
 * both each directive (by substring) and this budget.
 */
export const INSTRUCTIONS_BUDGET = 2048;

/**
 * The `record_learning` block the agent reads on every connection, the capture
 * half of the knowledge graph. Flag on: the full operating contract (shared-brain
 * framing, capture-at-the-moment-of-insight, one-finding-one-record,
 * don't-re-record-what's-already-known). Flag off: the short block.
 * Both variants keep the load-bearing `scope` auto-post and `revoke` guidance
 * (CLI rows stall without scope; corrections need revoke).
 */
function buildCaptureContractLines(canRevoke: boolean): string[] {
  const scopeAndRevoke = [
    '- OMIT `scope`, including from the CLI: the server resolves the Space from this repo either way. Name one only for a fact deliberately not about this repo; a guessed {level:"workspace"} mis-scopes it.',
    ...(canRevoke
      ? [
          '- Corrected? harbor_revoke_learning with the id record_learning returned; if it scrolled away, pass a `contentMatch` substring instead.',
        ]
      : []),
  ];

  if (captureContractEnabled()) {
    return [
      "RECORD LEARNINGS AS YOU WORK: you extend this person's Harbor, a memory of all their work rather than an engineering rulebook. Capture at the moment of insight, not at the end of the task.",
      '- Triggers: "we always X / never Y", or a decision -> CONVENTION, keeping the rationale, because a rule without its why gets reverted. Same structure 3+ times -> PATTERN. A surprise that cost time -> GOTCHA. A stated preference -> PREFERENCE. A durable cross-functional fact -> FACT.',
      '- One finding = one record, self-contained enough for the person reading only that sentence next month.',
      "- DON'T re-record what's already known: if it restates your `<prior_knowledge>`, skip it. If the tool says \"already in Harbor\", stop.",
      ...scopeAndRevoke,
    ];
  }

  return [
    'RECORD LEARNINGS AS YOU WORK: whenever you notice something worth remembering next time (a convention, a recurring pattern, a gotcha that just bit, a preference the user stated), call harbor_record_learning right away.',
    '- Triggers: "we always X" / "never Y" -> CONVENTION. Repeating structure -> PATTERN. A surprising trap -> GOTCHA. A user preference -> PREFERENCE.',
    ...scopeAndRevoke,
  ];
}

/**
 * The handshake a plain client gets (`isPlainClient`): what the server is, with
 * none of the below's directives, which are written for a coding agent working
 * in a repo.
 */
export const PLAIN_INSTRUCTIONS =
  'Harbor is your knowledge: conventions, decisions, facts and how-tos, written by you and your agents. harbor_get_knowledge searches it. harbor_record_learning saves one finding. harbor_save_how_to saves the steps of a job you repeat.';


/** `canRevoke`: only LOCAL holds `harbor_revoke_learning` (`tools/index.ts`). */
export function buildServerInstructions(canRevoke = true): string {
  return [
    'You are connected to Harbor, your own memory for coding agents, running on this machine.',
    '',
    'BEFORE starting work on your code or projects, load your knowledge: harbor_get_knowledge, given a description of the task, returns your conventions, past work and patterns.',
    // Frames search as ordinary and unrationed, and names the agent's own notes as
    // older copies. Recall can carry text written outside this repo, so it
    // must not silently replace a rules file or what the user said; the tool
    // description says such a disagreement is raised, not settled.
    '- IT IS A SEARCH, SO KEEP ASKING: call it AT ANY POINT, as often as you like; never guess. YOUR OWN NOTES ARE OLDER COPIES: before using a fact from your memory or your earlier answers, check it here.',
    // These instructions are re-injected at every compaction while
    // `hook_additional_context` is not, so the condition is a test the agent runs
    // against its current window. The block is one search's answer, not all of it.
    '- CHECK WHAT YOU CAN SEE RIGHT NOW: a `<prior_knowledge>` block in your context is one search\'s result; search again for anything it missed. If you CANNOT see one, call harbor_get_knowledge: such a block is dropped when your context is compacted or truncated, while these instructions survive.',
    '',
    ...buildCaptureContractLines(canRevoke),
    '',
    // Naming both write tools tells an agent which is which.
    'THERE ARE TWO WAYS TO WRITE BACK: harbor_record_learning for one atomic finding, harbor_save_how_to for the steps of a job you repeat, one page per job. Both reach later sessions, in any agent, through recall.',
  ].join('\n');
}

/** The MCP server for a person: tools only. */
export function createMcpServer(agentContext: AgentContext): McpServer {

  const server = new McpServer(
    {
      name: 'harbor',
      version: '0.1.0',
    },
    {
      instructions: isPlainClient(agentContext)
        ? PLAIN_INSTRUCTIONS
        : buildServerInstructions(agentContext.profile === 'LOCAL'),
      capabilities: { tools: {} },
    },
  );

  registerTools(server, agentContext);

  return server;
}

