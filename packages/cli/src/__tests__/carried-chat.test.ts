/**
 * A chat the Threads page carried into a message (a fork, or a switch to another agent mid-chat)
 * is never read as the person's words: capture learns nothing from inside the `<carried_chat>`
 * fence, and recall searches only on what follows it. Each reader of the person's words is run on
 * the same carried message, which holds a rule said in the earlier chat.
 *
 * Reads the hook sources the build ships; no hook process runs here (the prompt hook's request is
 * in `recall-redelivery.test.ts`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { correctionBody, typedProse } from '../hooks/_correction.mjs';
// @ts-expect-error: a plain `.mjs` with no types, typed below.
import { ownWords, splitCarried } from '../hooks/_carried.mjs';
import { captureHints, typedText } from '../hooks/_capture-hints.mjs';
import { readPickedTurn, readPreviousTurn } from '../hooks/_session-read.mjs';
import { promptLines, ruleStatedLines } from '../hooks/_spoken-rule.mjs';
import { personPrompt } from '../hooks/_transcript.mjs';

const split = splitCarried as (text: unknown) => { carried: string | null; rest: string };
const own = ownWords as (text: unknown) => string;
const typed = typedText as (blocks: readonly object[]) => string;
const hintsOf = captureHints as (transcript: string, root: string, cwd: string) => string[];
const previousTurn = readPreviousTurn as (path: string, current: string) => string;
const picked = readPickedTurn as (path: string) => { typed: string[] };
const lines = promptLines as (prompt: string) => string[];
const stated = ruleStatedLines as (prompt: string) => Array<{ line: string }>;
const prompt = personPrompt as (entry: object) => string | null;

/** The rule said in the earlier chat. Read as said now, capture would learn it a second time. */
const OLD_RULE = 'from now on always deploy the consumer with terraform, never by hand';
const WORDS = 'now add a retry to the payment webhook please';

/** A fork's first message, as `forks.ts` sends it. */
const FORK = [
  '<carried_chat>',
  'This chat carries on from an earlier chat with you, "Cart". Here is that chat up to the point I am carrying on from:',
  '',
  '<earlier-chat>',
  `Me: ${OLD_RULE}`,
  '',
  'You (Claude Code): Noted.',
  '</earlier-chat>',
  '',
  'Carry on from there. My next message follows this block.',
  '</carried_chat>',
  '',
  WORDS,
].join('\n');

/** A switch's first message, as `switches.ts` sends it, rules and all. */
const SWITCH = [
  '<carried_chat>',
  "Harbor moved this chat to you from Claude Code. You were not in it, so this is what Harbor carried: the chat as text and the rules Harbor keeps here. You did not see Claude Code's tool calls, files or command output, so check anything you rely on.",
  '',
  '<earlier-chat>',
  `Me: ${OLD_RULE}`,
  '</earlier-chat>',
  '',
  '<carried-rules>',
  "Harbor's rules for this folder:",
  '- Never use npm, always pnpm.',
  '</carried-rules>',
  '',
  'That is all Harbor carried. My next message follows this block.',
  '</carried_chat>',
  '',
  WORDS,
].join('\n');

/** A switch sent before the fence, which transcripts still hold. */
const LEGACY = [
  'Harbor moved this chat back to you from Codex. This is what happened while you were away, as text.',
  '<while-away>',
  `Me: ${OLD_RULE}`,
  '</while-away>',
  'That is all Harbor carried. My next message:',
  WORDS,
].join('\n\n');

const CARRIED = [FORK, SWITCH, LEGACY];

describe('the split', () => {
  it("leaves only the person's words, in either format", () => {
    for (const text of CARRIED) {
      expect(own(text)).toBe(WORDS);
      expect(split(text).carried).toContain(OLD_RULE);
    }
  });

  it('takes a fence cut short before its close as all carried', () => {
    expect(own(FORK.slice(0, FORK.indexOf('</earlier-chat>')))).toBe('');
  });

  it('leaves a message with no carried chat as it was, a tag typed mid-message included', () => {
    const text = 'why does <carried_chat> show in the bubble?\nfix it';
    expect(split(text)).toEqual({ carried: null, rest: text });
    expect(own(OLD_RULE)).toBe(OLD_RULE);
    expect(own(undefined)).toBe('');
  });
});

describe('capture learns nothing from the carried chat', () => {
  it("the Stop pass's typed text, under Claude Code, Codex and Cursor", () => {
    expect(typed([{ type: 'text', text: FORK }])).toBe(WORDS);
    expect(typed([{ type: 'input_text', text: SWITCH }])).toBe(WORDS);
    expect(typed([{ type: 'text', text: `<timestamp>x</timestamp><user_query>\n${FORK}\n</user_query>` }])).toBe(WORDS);
    expect(typed([{ type: 'text', text: LEGACY }])).toBe(WORDS);
  });

  it('the person-prompt reader counts the words, not the carried rule', () => {
    const entry = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: SWITCH }] } };
    expect(prompt(entry)).toBe(WORDS);
  });

  it("the spoken-rule detector reads no line of the carried chat or its rules", () => {
    for (const text of CARRIED) {
      expect(lines(text)).toEqual([WORDS]);
      expect(stated(text)).toEqual([]);
    }
    // Control: the same rule typed now is read.
    expect(stated(OLD_RULE).map((match) => match.line)).toEqual([OLD_RULE]);
  });

  it('the correction report sends only the words after the fence', () => {
    for (const text of CARRIED) expect(typedProse(text)).toBe(WORDS);
  });

  describe('from a transcript', () => {
    let dir: string;
    let path: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'harbor-carried-'));
      path = join(dir, 'session.jsonl');
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const user = (text: string): object => ({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text }] },
    });
    const agent = (text: string): object => ({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
    const write = (...records: object[]): void => {
      writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    };

    it('the Stop hint quotes no rule from the carried chat', () => {
      for (const text of CARRIED) {
        write(user(text), agent('Retry added.'));
        expect(hintsOf(path, dir, dir)).toEqual([]);
      }
      // Control: the same rule typed now is quoted.
      write(user(OLD_RULE), agent('Noted.'));
      expect(hintsOf(path, dir, dir)).toEqual([`you said "${OLD_RULE}"`]);
    });

    it("the correction report, the picked-turn quotes and the turn before read the person's words only", () => {
      write(user(SWITCH), agent('Retry added.'));
      const body = correctionBody({ sessionId: 's', originUrl: 'https://github.com/acme/repo', prompt: FORK, transcriptPath: path });
      expect(body?.said).toBe(WORDS);
      expect(picked(path).typed).toEqual([WORDS]);
      expect(previousTurn(path, 'and the timeout?')).toBe(`User: ${WORDS}\nAssistant: Retry added.`);
    });
  });
});
