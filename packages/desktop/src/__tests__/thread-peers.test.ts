import { describe, expect, it } from 'vitest';

import { parseThread } from '../harbor-cli.js';

const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], events: [], truncated: false };

describe('parseThread peers', () => {
  it("copies other sessions' messages, dropping a row that is not one", () => {
    const peer = { from: 'pr-tab', summary: 'PR tab done', text: 'Built.', at: '2026-12-11T20:52:22.000Z', messageIndex: 1 };
    const thread = parseThread(JSON.stringify({ ok: true, thread: { ...base, peers: [peer, { from: '', text: 'x' }, 'junk'] } }));
    expect(thread?.peers).toEqual([peer]);
  });

  it('leaves the field out for an older CLI', () => {
    expect(parseThread(JSON.stringify({ ok: true, thread: base }))).not.toHaveProperty('peers');
  });
});
