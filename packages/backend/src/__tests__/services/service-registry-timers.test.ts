import { serviceFactory } from '@/services/service-factory';
import { serviceRegistry } from '@/services/service-registry';

function cleanupTimerOf(singleton: unknown): NodeJS.Timeout {
  const timer = (singleton as { cleanupTimer?: NodeJS.Timeout | null })
    .cleanupTimer;
  if (!timer) throw new Error('no cleanupTimer on this singleton');
  return timer;
}

describe('housekeeping timers are unref’d', () => {
  it('ServiceRegistry’s hourly cleanup timer does not hold the loop open', () => {
    const timer = cleanupTimerOf(serviceRegistry);
    expect(timer.hasRef()).toBe(false);
  });

  it('ServiceFactory’s hourly cleanup timer does not hold the loop open', () => {
    const timer = cleanupTimerOf(serviceFactory);
    expect(timer.hasRef()).toBe(false);
  });

  it('the timers still EXIST: unref must not be confused with clearing them', () => {
    // A future "fix" that deleted the interval would also make `hasRef` moot,
    // and would silently stop the hourly cleanup on the server. Both assertions
    // together say: still scheduled, just not process-holding.
    expect(cleanupTimerOf(serviceRegistry)).toBeDefined();
    expect(cleanupTimerOf(serviceFactory)).toBeDefined();
  });
});
