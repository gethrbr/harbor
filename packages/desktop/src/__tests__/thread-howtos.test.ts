import { describe, expect, it } from 'vitest';

import { parseThread } from '../harbor-cli.js';

describe('parseThread howTos', () => {
  const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], events: [], truncated: false };
  const saved = { at: '2026-12-10T09:03:00.000Z', title: 'Release the CLI', state: 'live', messageIndex: 2 };

  it('copies the how-tos the agent saved, dropping a row that is not one', () => {
    const thread = parseThread(
      JSON.stringify({
        ok: true,
        thread: {
          ...base,
          howTos: [
            saved,
            { ...saved, title: 'Rotate the keys', state: 'waiting', messageIndex: null },
            { ...saved, state: 'gone' },
            { ...saved, title: '  ' },
            { ...saved, at: 'yesterday' },
            'not a row',
          ],
        },
      })
    );
    expect(thread?.howTos).toEqual([saved, { ...saved, title: 'Rotate the keys', state: 'waiting', messageIndex: null }]);
  });

  it('keeps null as null, and leaves the field out for an older CLI', () => {
    expect(parseThread(JSON.stringify({ ok: true, thread: { ...base, howTos: null } }))?.howTos).toBeNull();
    expect(parseThread(JSON.stringify({ ok: true, thread: base }))).not.toHaveProperty('howTos');
  });
});
