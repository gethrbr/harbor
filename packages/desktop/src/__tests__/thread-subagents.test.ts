import { describe, expect, it } from 'vitest';

import { parseThread } from '../harbor-cli.js';

describe('parseThread subagents', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], events: [], truncated: false };
  const agent = {
    id: 'toolu_1',
    agentId: 'a1',
    description: 'Find the config loader',
    type: 'Explore',
    name: null,
    background: false,
    status: 'running',
    startedAt: '2026-12-10T09:03:00.000Z',
    endedAt: null,
    durationMs: null,
    steps: 2,
    lastStep: { name: 'Read', detail: '/repo/src/app.ts' },
    recentSteps: [
      { name: 'Grep', detail: 'loadConfig' },
      { name: 'Read', detail: '/repo/src/app.ts' },
    ],
    answer: null,
    messageIndex: 1,
  };

  it('copies each subagent, dropping a row that is not one and a step that is not one', () => {
    const done = { ...agent, id: 'toolu_2', status: 'done', endedAt: '2026-12-10T09:05:00.000Z', durationMs: 120000, answer: 'In src/config.ts.' };
    const thread = parseThread(
      JSON.stringify({
        ok: true,
        thread: {
          ...base,
          subagents: [
            { ...agent, recentSteps: [...agent.recentSteps, 'not a step', { name: '' }] },
            done,
            { ...agent, status: 'lost' },
            { ...agent, id: '' },
            { ...agent, startedAt: 'yesterday' },
            { ...agent, messageIndex: -1 },
            'not a row',
          ],
        },
      })
    );
    expect(thread?.subagents).toEqual([agent, done]);
  });

  it('keeps null as null, and leaves the field out for an older CLI', () => {
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...base, subagents: null } }))?.subagents).toBeNull();
    expect(parseThread(JSON.stringify({ ok: true, thread: base }))).not.toHaveProperty('subagents');
  });
});
