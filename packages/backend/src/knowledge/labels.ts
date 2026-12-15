/** The names a person reads for agents and sources. */
import type { AgentId, SourceKind } from './contract';
import { listWords } from './text';

export const AGENT_LABEL: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

export const SOURCE_LABEL: Record<SourceKind, string> = {
  'claude-md': 'CLAUDE.md',
  'agents-md': 'AGENTS.md',
  'cursor-rule': '.cursor/rules',
  cursorrules: '.cursorrules',
  'copilot-instructions': 'copilot-instructions.md',
  'copilot-path-instructions': 'Copilot path instructions',
  'gemini-md': 'GEMINI.md',
  'windsurf-rules': '.windsurfrules',
  'antigravity-rule': 'Antigravity rules',
  'global-claude-md': 'Your main CLAUDE.md',
  'global-agents-md': 'Your main AGENTS.md',
  'claude-memory': 'Notes Claude wrote itself',
  'codex-memory': 'Notes Codex wrote itself',
  skill: 'Skills',
  harbor: 'Harbor',
};

/** A source name inside a sentence: "notes Claude wrote itself", "your main CLAUDE.md". */
export function inSentence(label: string): string {
  return /^(Notes|Your) /.test(label)
    ? label[0]!.toLowerCase() + label.slice(1)
    : label;
}

/** The scanner's names for the parts read before every message, in the screens' words. */
const PART_LABEL: Record<string, string> = {
  'MCP tool lists': 'Tools it can use',
  'Skills list': 'Skills it can use',
  'Claude memory': 'Notes Claude wrote itself',
  'Codex memory': 'Notes Codex wrote itself',
  'Your global CLAUDE.md': 'Your main CLAUDE.md',
};

/**
 * A tool server some apps name only by a generated id ("93089486-42cd-...
 * tools"). The id means nothing to a person, so it reads as a tool server.
 */
const RAW_ID_TOOLS =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}( tools)?$/i;

export function partLabel(label: string): string {
  if (RAW_ID_TOOLS.test(label)) return 'A tool server';
  return PART_LABEL[label] ?? label;
}

/** About 1,000 tokens to a page: `3900` is "about 4 pages". */
export function pagesFor(tokens: number): string {
  const pages = Math.round(tokens / 1000);
  return pages <= 1 ? 'about a page' : `about ${pages} pages`;
}

/** "Codex and Copilot", in the contract's agent order. */
export function agentsLabel(agents: readonly AgentId[]): string {
  return listWords(agents.map((a) => AGENT_LABEL[a]));
}

/** Memory notes: one fact per file, written by the agent itself. */
export function isMemory(kind: SourceKind): boolean {
  return kind === 'claude-memory' || kind === 'codex-memory';
}

/** Kinds that live in a file Harbor may edit line by line. */
export function isLineEditable(kind: SourceKind): boolean {
  return kind !== 'harbor' && kind !== 'skill';
}
