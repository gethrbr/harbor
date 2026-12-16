import { describe, expect, it } from 'vitest';

import { stampedFromSnapshot, type ThreadMessage, type ThreadSnapshot } from '../commands/thread.js';

const snapshot = (prompts: { at: string; text: string }[]): ThreadSnapshot => ({
  vendor: 'antigravity',
  at: '2026-12-16T22:10:25.517Z',
  transcriptPath: null,
  prompts,
  reply: null,
});

const user = (text: string): ThreadMessage => ({ role: 'user', text, at: null });
const agent = (text: string): ThreadMessage => ({ role: 'agent', text, at: null });

describe('an Antigravity chat, which has no times of its own', () => {
  it('stamps the person messages with the times the hooks kept for the same words, newest first', () => {
    const chat = [user('older ask'), agent('a'), user('do Israel?'), agent('b'), user('haha what is this\n/tmp/shot.png'), agent('c')];
    const kept = snapshot([
      { at: '2026-12-16T22:07:16.877Z', text: 'do Israel?' },
      { at: '2026-12-16T22:08:30.293Z', text: 'haha what is this\n\nImage attached' },
    ]);
    expect(stampedFromSnapshot(chat, kept).map((message) => message.at)).toEqual([
      null,
      null,
      '2026-12-16T22:07:16.877Z',
      null,
      '2026-12-16T22:08:30.293Z',
      null,
    ]);
  });

  it('gives the same words sent twice each its own time, and never stamps an earlier message with a later time', () => {
    const chat = [user('continue'), agent('a'), user('continue'), agent('b')];
    const kept = snapshot([
      { at: '2026-12-16T21:00:00.000Z', text: 'continue' },
      { at: '2026-12-16T22:00:00.000Z', text: 'continue' },
    ]);
    expect(stampedFromSnapshot(chat, kept).map((message) => message.at)).toEqual([
      '2026-12-16T21:00:00.000Z',
      null,
      '2026-12-16T22:00:00.000Z',
      null,
    ]);
  });

  it('keeps a message that already has a time, and a chat with no snapshot, as they are', () => {
    const timed: ThreadMessage = { role: 'user', text: 'hi', at: '2026-12-16T20:00:00.000Z' };
    const kept = snapshot([{ at: '2026-12-16T22:00:00.000Z', text: 'hi' }]);
    expect(stampedFromSnapshot([timed], kept)).toEqual([timed]);
    expect(stampedFromSnapshot([user('hi')], null)).toEqual([user('hi')]);
  });
});
