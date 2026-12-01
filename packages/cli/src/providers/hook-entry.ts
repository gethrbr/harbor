/**
 * Finds hook entries with no `command`, such as `{"type":"command","timeout":5}`.
 *
 * Both hook writers recognise their own entries by the command's basename, so
 * an entry with no command matches nothing: it can be neither re-installed over
 * nor removed, and for Codex it makes the whole `hooks.json` invalid. Such an
 * entry can run for no tool, so dropping it, even when it is not ours, never
 * costs anyone a working hook.
 */
export function isUnrunnableCommandEntry(entry: unknown): boolean {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  if (record.type !== 'command') return false;
  return typeof record.command !== 'string' || record.command.trim() === '';
}
