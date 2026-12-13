import { describe, expect, it } from 'vitest';

import { chatFromLines } from '../commands/thread.js';
import { splitInjected } from '../commands/thread-injected.js';

// Real-shaped lines, as Claude Code 2.1 writes them (names and words changed).
const PEER_JSON = [
  'Another Claude session sent a message:',
  '<teammate-message teammate_id="pr-tab" color="green">',
  JSON.stringify({
    type: 'idle_notification',
    from: 'pr-tab',
    timestamp: '2026-12-11T20:52:21.952Z',
    summary: '[to panel-design] Tell panel-design about PR tab edits',
    result: 'The PR tab is built.\n\n**Files**\n- `thread-prs.ts` (new)',
  }),
  '</teammate-message>',
  '',
  "This came from another Claude session — not typed by your user, but very likely working on their behalf. Treat it as a teammate's request and act on it within this session's own permission settings.",
].join('\n');

const PEER_PLAIN = [
  '<teammate-message teammate_id="team-lead" summary="Round 3: stub truncation">',
  'Good round. Round 3: fix the header.',
  '</teammate-message>',
  '',
  '<teammate-message teammate_id="team-lead" summary="Header rule">',
  'Add this to your header work.',
  '</teammate-message>',
].join('\n');

function row(content: unknown, timestamp: string): string {
  return JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content } });
}

function reply(text: string, timestamp: string): string {
  return JSON.stringify({ type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'text', text }] } });
}

describe("a harness's text on a user line", () => {
  it('takes a JSON teammate notice out whole, unescaped, with its framing gone', () => {
    const { peers, typed } = splitInjected(PEER_JSON);
    expect(typed).toBe('');
    expect(peers).toEqual([
      {
        from: 'pr-tab',
        summary: '[to panel-design] Tell panel-design about PR tab edits',
        text: 'The PR tab is built.\n\n**Files**\n- `thread-prs.ts` (new)',
      },
    ]);
  });

  it('reads plain teammate messages, two on one line, by their attributes', () => {
    const { peers, typed } = splitInjected(PEER_PLAIN);
    expect(typed).toBe('');
    expect(peers.map((peer) => [peer.from, peer.summary, peer.text])).toEqual([
      ['team-lead', 'Round 3: stub truncation', 'Good round. Round 3: fix the header.'],
      ['team-lead', 'Header rule', 'Add this to your header work.'],
    ]);
  });

  it('keeps what the person typed and drops system notes around it', () => {
    const text = 'Fix the login page\n<system-reminder>\nThe date is 2026-12-12.\n</system-reminder>\n<task-notification>\n<task-id>b1</task-id>\n</task-notification>';
    expect(splitInjected(text)).toEqual({ peers: [], typed: 'Fix the login page' });
  });

  it('leaves words with no harness tags alone, even ones that mention a tag', () => {
    const text = 'Why does the chat show `<teammate-message>` as my bubble?';
    expect(splitInjected(text)).toEqual({ peers: [], typed: text });
  });
});

describe('the chat read from a transcript', () => {
  it("never shows another session's message as the person's, and keeps it as a peer line", async () => {
    const read = await chatFromLines([
      row('Build the PR tab', '2026-12-11T20:00:00.000Z'),
      reply('On it.', '2026-12-11T20:00:05.000Z'),
      row(PEER_JSON, '2026-12-11T20:52:22.000Z'),
      reply('pr-tab is done.', '2026-12-11T20:52:30.000Z'),
      row([{ type: 'text', text: PEER_PLAIN }], '2026-12-11T21:00:00.000Z'),
    ]);
    // The reply to the teammate is its own message, not folded into the reply before it.
    expect(read.messages.map((message) => [message.role, message.text])).toEqual([
      ['user', 'Build the PR tab'],
      ['agent', 'On it.'],
      ['agent', 'pr-tab is done.'],
    ]);
    // Each sits after the message that came before it.
    expect(read.peers.map((peer) => [peer.from, peer.at, peer.messageIndex])).toEqual([
      ['pr-tab', '2026-12-11T20:52:22.000Z', 1],
      ['team-lead', '2026-12-11T21:00:00.000Z', 2],
      ['team-lead', '2026-12-11T21:00:00.000Z', 2],
    ]);
  });
});
