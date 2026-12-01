/**
 * The session row an agent's hooks keep, and the one rule that turns its
 * timestamps into a state.
 */

/** The hook events a session row counts. Claude Code's names; other vendors map onto them. */
export const AGENT_SESSION_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'SessionEnd',
] as const;

/** What a session row reads as. `waiting` is the one a person acts on: the agent finished its turn. */
export type AgentSessionState = 'live' | 'idle' | 'lost' | 'waiting' | 'done';

/** Last seen under this: live. */
export const AGENT_SESSION_LIVE_MS = 5 * 60 * 1000;
/**
 * Last seen under this: idle. Past it, with no end: lost. Also how long a
 * stopped turn reads `waiting` before it reads `done`.
 */
export const AGENT_SESSION_IDLE_MS = 30 * 60 * 1000;

interface AgentSessionClock {
  lastSeenAt: Date;
  stoppedAt: Date | null;
  endedAt: Date | null;
}

/**
 * The state is computed from timestamps at read time, never stored: a session
 * whose container died sends nothing, and "lost" has to appear with no hook
 * involved. First match wins:
 *
 *   SessionEnd seen                      done
 *   Stop seen, under 30 min ago          waiting
 *   Stop seen, 30 min or more ago        done
 *   last seen under 5 min / 30 min       live / idle
 *   otherwise                            lost
 *
 * Stop is the end of a TURN, not of the session:
 * both vendors send it every time the agent hands back to its
 * person, so it reads `waiting`. It turns `done` after 30 min because Codex
 * never sends SessionEnd, and a finished Codex task would otherwise wait
 * forever. The next event clears `stoppedAt`, so a session prompted again is
 * live again.
 */
export function agentSessionState(
  row: AgentSessionClock,
  now: Date
): AgentSessionState {
  if (row.endedAt) return 'done';
  if (row.stoppedAt) {
    const sinceStop = now.getTime() - row.stoppedAt.getTime();
    return sinceStop < AGENT_SESSION_IDLE_MS ? 'waiting' : 'done';
  }
  const age = now.getTime() - row.lastSeenAt.getTime();
  if (age < AGENT_SESSION_LIVE_MS) return 'live';
  if (age < AGENT_SESSION_IDLE_MS) return 'idle';
  return 'lost';
}
