/**
 * Chat titles with no model (`hooks/_title.mjs`): the first substantive ask, cleaned, else
 * "<agent> chat in <repo>". The Threads list, the left-off card and `<left_off>` share it.
 * Pure functions, plus a transcript head read from a scratch folder; nothing touches HOME.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

interface TitleModule {
  skipReason(text: string): string | null;
  cleanTitle(text: string, max?: number): string;
  chatTitle(asks: string[], names?: { agent?: string; repo?: string }): string;
  fallbackTitle(agent: string, repo: string): string;
  carriedAsks(text: string): string[];
  transcriptHead(path: string): { derived: Array<{ id: string; via: string }>; asks: string[] };
  chatSessions(snaps: unknown[]): { sessions: Array<{ id: string }>; chatOf(id: string): string };
  titleOfSessions(members: Array<{ id: string }>, names: { agent: string; repo: string }): string;
}

const TITLE = fileURLToPath(new URL('../../hooks/_title.mjs', import.meta.url));
const title = (await import(TITLE)) as TitleModule;
const scratch = mkdtempSync(join(tmpdir(), 'harbor-chat-title-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('which asks can name a chat', () => {
  it.each([
    'yes',
    'ok',
    'yalla continue',
    'ok yalla lets continue',
    'think so',
    'go',
    'lets continue',
    'yes sexy',
    'do that',
    'fix all',
    'כן',
    'יאללה',
    'יאללה תמשיך',
    'היי',
    '[Image #3]',
  ])('skips the reply "%s"', (ask) => {
    expect(title.skipReason(ask)).not.toBeNull();
  });

  it('skips slash commands, Harbor commands, pasted handoffs and shell lines', () => {
    expect(title.skipReason('/compact')).toBe('slash command');
    expect(title.skipReason('handoff pick cmxjc70hh03b5p9j1wzvlk191')).toBe('Harbor command');
    expect(title.skipReason('<carried_chat>\nHarbor moved this chat to you\n</carried_chat>')).toBe('empty');
    expect(title.skipReason('This session is being continued from a previous conversation')).toBe('not the person');
    expect(title.skipReason('npm i -g harborloop && harbor local')).toBe('code');
  });

  it('takes four meaningful words, a request with a subject, or a real question', () => {
    expect(title.skipReason('what composio doin in my app its second time')).toBeNull();
    expect(title.skipReason('fix the cart')).toBeNull();
    expect(title.skipReason('please rename the settings page')).toBeNull();
    expect(title.skipReason('why does the login fail?')).toBeNull();
    expect(title.skipReason('כיביתי פה 27 סקילים שלא השתמשתי בהם')).toBeNull();
    expect(title.skipReason('and the tests')).toBe('too short');
  });
});

describe('an ask made a title', () => {
  it('drops filler, links, paths and markdown, and keeps a file that is the subject', () => {
    expect(title.cleanTitle('ok so can u please fix the **login** bug https://x.dev/issue/4')).toBe('Fix the login bug');
    expect(title.cleanTitle('i want you to look at `src/app/routes/home.tsx` again')).toBe('Look at home.tsx again');
    expect(title.cleanTitle('btw we can copy this feature https://impeccable.style/pro/')).toBe('We can copy this feature');
    expect(title.cleanTitle('look like shit plz format them well!')).toBe('Look like shit format them well');
  });

  it('cuts at a word near 48 characters, with no stop or dangling word at the end', () => {
    const cut = title.cleanTitle('In one line: what are the script names in the root package.json?');
    expect(cut).toBe('In one line: what are the script names');
    expect(cut.length).toBeLessThanOrEqual(48);
    expect(title.cleanTitle('Move billing to the new client. Then the tests.')).toBe('Move billing to the new client');
  });

  it('is the first substantive ask, else "<agent> chat in <repo>"', () => {
    expect(title.chatTitle(['yes', 'ok yalla lets continue', 'add dark mode to the settings page', 'go'])).toBe(
      'Add dark mode to the settings page'
    );
    expect(title.chatTitle(['yes', 'היי'], { agent: 'Codex', repo: 'harbor' })).toBe('Codex chat in harbor');
    expect(title.fallbackTitle('Gemini CLI', '')).toBe('Gemini CLI chat');
  });
});

describe('one chat across sessions', () => {
  it('reads the asks a carried chat brought, multi-line messages whole', () => {
    const carried =
      '<carried_chat>\nHarbor moved this chat to you from Claude Code.\n\n<earlier-chat>\n\nMe (first message): handoff pick\n\nMe: ok so lets forget about phone now,\nand collect the praise for the launch\n\nClaude Code: On it.\n</earlier-chat>\n</carried_chat>\n\nnow do it';
    expect(title.carriedAsks(carried)).toEqual(['handoff pick', 'ok so lets forget about phone now,\nand collect the praise for the launch']);
  });

  it('reads the first asks and same-chat links from a transcript head', () => {
    const path = join(scratch, 'head.jsonl');
    writeFileSync(
      path,
      [
        { type: 'derived-from', sessionId: 'b', sessions: [{ id: 'a', via: 'compact' }] },
        { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
        { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } },
        { type: 'user', message: { content: [{ type: 'text', text: 'ship the 0.9 release' }] } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'and the notes' } },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n')
    );
    expect(title.transcriptHead(path)).toEqual({ derived: [{ id: 'a', via: 'compact' }], asks: ['ship the 0.9 release', 'and the notes'] });
  });

  it("names a resumed chat by the original's first ask", () => {
    const later = join(scratch, 'later.jsonl');
    writeFileSync(later, JSON.stringify({ type: 'derived-from', sessionId: 'b', sessions: [{ id: 'a', via: 'compact' }] }));
    const { sessions, chatOf } = title.chatSessions([
      { sessionId: 'a', at: '2026-12-10T09:00:00.000Z', prompts: [{ text: 'migrate billing to the new client' }] },
      { sessionId: 'b', at: '2026-12-11T09:00:00.000Z', transcriptPath: later, prompts: [{ text: 'ok yalla lets continue' }] },
    ]);
    expect(chatOf('b')).toBe(chatOf('a'));
    expect(title.titleOfSessions(sessions, { agent: 'Claude Code', repo: 'shop' })).toBe('Migrate billing to the new client');
  });
});
