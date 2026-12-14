/**
 * Focus, the one project the thread list keeps to, kept on this computer so it
 * holds across restarts. Projects have no colours or logos any more: the list
 * names each project over its chats (thread-list.tsx, founder 12-14). The key
 * and shape stay as they were, so a Focus picked before is still read.
 */

export const PROJECT_LOOKS_KEY = "harbor.projectLooks";

interface ProjectLooks {
  /** The project Focus keeps the list to; null shows them all. */
  readonly focus: string | null;
}

const EMPTY: ProjectLooks = { focus: null };

function read(): ProjectLooks {
  try {
    const raw = window.localStorage.getItem(PROJECT_LOOKS_KEY);
    if (!raw) return EMPTY;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return EMPTY;
    const { focus } = parsed as Record<string, unknown>;
    return { focus: typeof focus === "string" ? focus : null };
  } catch {
    // No storage (a locked-down profile) or a broken value: no Focus kept.
    return EMPTY;
  }
}

let current: ProjectLooks | null = null;

/** The project Focus keeps the list to, or null. */
export function readFocus(): string | null {
  current ??= read();
  return current.focus;
}

export function writeFocus(project: string | null): void {
  if (readFocus() === project) return;
  current = { focus: project };
  try {
    window.localStorage.setItem(PROJECT_LOOKS_KEY, JSON.stringify(current));
  } catch {
    // Kept for this session only when storage refuses it.
  }
}

/** For tests: forget the cached Focus so the next read is from storage. */
export function resetProjectLooksForTests(): void {
  current = null;
}
