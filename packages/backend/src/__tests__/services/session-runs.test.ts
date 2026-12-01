import {
  findDuplicateToolKeys,
  type RunRow,
  TOOL_AFTER_LAST_PROMPT_MS,
  TOOL_BEFORE_FIRST_PROMPT_MS,
} from '@/services/session-runs';

const T0 = new Date('2026-09-25T10:00:00.000Z').getTime();
const at = (ms: number): Date => new Date(T0 + ms);
const MIN = 60_000;

const hook = (sessionId: string, ms: number, userId = 'u1'): RunRow => ({
  sessionId,
  userId,
  surface: 'cli-hook',
  occurredAt: at(ms),
});
const tool = (
  sessionId: string,
  ms: number,
  userId: string | null = 'u1'
): RunRow => ({
  sessionId,
  userId,
  surface: 'claude-code',
  occurredAt: at(ms),
});

describe('findDuplicateToolKeys', () => {
  it('folds a tool key called between two prompts of a hook session', () => {
    const rows = [hook('h1', 0), hook('h1', 20 * MIN), tool('m1', 5 * MIN)];
    expect([...findDuplicateToolKeys(rows)]).toEqual(['m1']);
  });

  it('folds a tool key called in the long turn after the last prompt', () => {
    const rows = [hook('h1', 0), tool('m1', TOOL_AFTER_LAST_PROMPT_MS - MIN)];
    expect(findDuplicateToolKeys(rows).has('m1')).toBe(true);
  });

  it('keeps a tool key that started after every hook session had gone quiet', () => {
    const rows = [hook('h1', 0), tool('m1', TOOL_AFTER_LAST_PROMPT_MS + MIN)];
    expect(findDuplicateToolKeys(rows).size).toBe(0);
  });

  it('keeps a tool key that ended before any hook session began', () => {
    const rows = [
      hook('h1', TOOL_BEFORE_FIRST_PROMPT_MS + 2 * MIN),
      tool('m1', 0),
    ];
    expect(findDuplicateToolKeys(rows).size).toBe(0);
  });

  it('never folds across people, or a key with no person', () => {
    const rows = [
      hook('h1', 0, 'u1'),
      tool('m-other', MIN, 'u2'),
      tool('m-anon', MIN, null),
    ];
    expect(findDuplicateToolKeys(rows).size).toBe(0);
  });

  it('never folds a hook key, however much it overlaps', () => {
    const rows = [hook('h1', 0), hook('h2', MIN)];
    expect(findDuplicateToolKeys(rows).size).toBe(0);
  });
});
