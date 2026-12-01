import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';

/**
 * Annotations for read-only harbor tools (recall and staged-learning listing).
 * Clients use these hints to decide on approval prompts: Codex CLI
 * auto-approves `readOnlyHint: true` calls. The write tools carry the sets
 * below; directories such as OpenAI's require explicit booleans on every tool.
 *
 * `readOnlyHint: true` means the handler persists nothing, audit rows
 * included. `src/__tests__/lib/tool-annotations.test.ts` enforces it.
 */
export const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * A write that only adds: `harbor_record_learning`. No `idempotentHint`, since
 * a second call records a second row (`tool-annotations.test.ts` holds every
 * write to that).
 *
 * Also `harbor_save_how_to`. Its save replaces the page agents get, but as a
 * new version beside every earlier one, so nothing is lost and a person can
 * revert: the same reason `record_learning` stays here when its newer rule
 * replaces a live one. It still leaves out `idempotentHint`, though an
 * identical save changes nothing: that is the backend's answer (`unchanged`),
 * not a promise this process can keep, and the rule above holds for every write.
 */
export const ADDITIVE_WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

/** A write that takes something back: `harbor_revoke_learning`. */
export const DESTRUCTIVE_WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};

