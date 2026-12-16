import { describe, expect, it } from 'vitest';

import { ANTIGRAVITY_RUNNER } from '../runners/antigravity.js';
import { RUNNERS } from '../runners/index.js';
import { ONE_TURN_ENV, oneTurnEnv } from '../thread-runs.js';

describe('oneTurnEnv', () => {
  it('sets the switch the prompt hook reads, only for an agent whose commands end with its answer', () => {
    expect(oneTurnEnv({ PATH: '/bin' }, true)).toEqual({ PATH: '/bin', [ONE_TURN_ENV]: '1' });
    expect(oneTurnEnv({ PATH: '/bin' }, false)).toEqual({ PATH: '/bin' });
    // The CLI's hooks/_one-turn.mjs reads this name.
    expect(ONE_TURN_ENV).toBe('HARBOR_ONE_TURN');
  });

  it('is set for Antigravity, whose agy -p ends the commands it started', () => {
    expect(ANTIGRAVITY_RUNNER.endsCommandsWithTurn).toBe(true);
    const others = Object.entries(RUNNERS)
      .filter(([, runner]) => runner.endsCommandsWithTurn === true)
      .map(([vendor]) => vendor);
    expect(others).toEqual(['antigravity']);
  });
});
