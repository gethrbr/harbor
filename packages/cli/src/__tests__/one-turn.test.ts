/**
 * The note to an agent whose commands end with its answer (`hooks/_one-turn.mjs`):
 * Harbor Code sets `HARBOR_ONE_TURN=1` for Antigravity, whose `agy -p` takes a dev
 * server it started down with it when the answer ends.
 */
import { describe, expect, it } from 'vitest';

import { ONE_TURN_ENV, oneTurnBlock } from '../hooks/_one-turn.mjs';

describe('oneTurnBlock', () => {
  it('says nothing to an agent run any other way', () => {
    expect(oneTurnBlock({})).toBeNull();
    expect(oneTurnBlock({ [ONE_TURN_ENV]: '0' })).toBeNull();
  });

  it('tells a one-answer agent to start what must keep running detached', () => {
    const block = oneTurnBlock({ [ONE_TURN_ENV]: '1' });
    expect(block).toMatch(/^<one_turn>\n[\s\S]*\n<\/one_turn>$/);
    expect(block).toContain('every command you started ends with it');
    expect(block).toContain('nohup <command> > /tmp/<name>.log 2>&1 &');
  });

  it('reads the same switch the desktop sets', () => {
    expect(ONE_TURN_ENV).toBe('HARBOR_ONE_TURN');
  });
});
