/**
 * After a compaction: what the agent still holds.
 *
 * A mid-session recall does not re-send what the session was already served.
 * A compaction breaks the premise: the host drops the earlier blocks, and the
 * restore re-sends only what fits its budget. Excluding the whole served set
 * after that would mean a fact the compaction took could never come back on a
 * delta.
 *
 * So the restore leaves a mark: when it ran, and which atoms it re-sent. A
 * later delta excludes those, plus whatever was served after the mark, and
 * nothing from before it.
 *
 * A restore writes no retrieval-log row, on purpose (see
 * `restoreSessionBundle`), so the mark lives here rather than in that table.
 * With no mark, the delta excludes the whole served set.
 */

/** A session left open overnight still has its last compaction marked. */
export const RESTORE_MARK_TTL_SECONDS = 24 * 60 * 60;

/** Whose session it is, as the hook posted it. */
interface RestoreMarkOwner {
  workspaceId: string;
  userId: string;
  sessionId: string;
}

/** The session's last restore. */
interface RestoreMark {
  /** Epoch ms the restore answered. */
  at: number;
  /** The atoms it re-sent: all the agent kept from before `at`. */
  atomIds: string[];
}

const KEY_PREFIX = 'kg-restore:v1';

function markKey(owner: RestoreMarkOwner): string {
  return `${KEY_PREFIX}:${owner.workspaceId}:${owner.userId}:${owner.sessionId}`;
}

/**
 * With no shared store the marks live in this process. Bounded, oldest first out, because nothing else ever empties it.
 */
const MEMORY_MAX = 10_000;
const memory = new Map<string, { mark: RestoreMark; expiresAt: number }>();

/**
 * Mark a restore.
 */
export async function markSessionRestored(
  owner: RestoreMarkOwner,
  mark: RestoreMark
): Promise<void> {
  const key = markKey(owner);
  memory.delete(key);
  memory.set(key, {
    mark,
    expiresAt: Date.now() + RESTORE_MARK_TTL_SECONDS * 1000,
  });
  while (memory.size > MEMORY_MAX) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

/** The session's last restore, or null when it has none (or it expired). */
export async function readSessionRestoreMark(
  owner: RestoreMarkOwner
): Promise<RestoreMark | null> {
  const key = markKey(owner);
  const held = memory.get(key);
  if (!held) return null;
  if (held.expiresAt > Date.now()) return held.mark;
  memory.delete(key);
  return null;
}
