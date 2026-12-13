/**
 * "Where you left off": on a chat's first prompt the hook sends `leftOffSince`, when the
 * oldest chat its brief names was last seen, and the answer's `learned` names the rules
 * put live on the repo since then. The floor is clamped to a week and never in the future.
 */
import { learnedSinceFloor } from '@/controllers/agent-sessions.controller';

jest.mock('@/lib/utils/db', () => ({ prisma: {} }));

const NOW = new Date('2026-12-11T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

describe('learnedSinceFloor', () => {
  it('starts at the chats the brief names', () => {
    expect(learnedSinceFloor('2026-12-10T09:00:00.000Z', NOW)).toEqual(
      new Date('2026-12-10T09:00:00.000Z')
    );
  });

  it('reaches back a week at most', () => {
    expect(learnedSinceFloor('2026-11-01T00:00:00.000Z', NOW)).toEqual(
      new Date(NOW.getTime() - 7 * DAY)
    );
  });

  it('reads nothing with no time, a bad time, or one not in the past', () => {
    expect(learnedSinceFloor(undefined, NOW)).toBeNull();
    expect(learnedSinceFloor('not a time', NOW)).toBeNull();
    expect(learnedSinceFloor('2026-12-12T00:00:00.000Z', NOW)).toBeNull();
  });
});
