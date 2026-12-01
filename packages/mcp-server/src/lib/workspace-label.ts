import type { AgentContext } from '../types/index.js';

/**
 * `" in Acme"` when the workspace has a name, `""` when it does not.
 *
 * Tool results name their workspace because "this workspace" is unanswerable
 * from inside a chat: the connector never says which one it is bound to, so an
 * empty list and a wrong-workspace list would look identical.
 *
 * Degrades to the caller's own wording, never to a guess. When no name
 * resolved, `fallback` reproduces the tool's existing phrase ("this space"),
 * so an unresolved name never renders "in undefined" or a raw id. Omit
 * `fallback` only where the tool had no such phrase.
 */
export function workspaceLabel(ctx: AgentContext, fallback?: string): string {
  if (ctx.workspaceName) return ` in ${ctx.workspaceName}`;
  return fallback ? ` in ${fallback}` : '';
}
