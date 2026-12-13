// Dictation in the reply box: the helper is found only on a Mac build that has
// it, only the Harbor page may start or stop it, its lines are checked, and its
// words reach the page tagged with the session that asked.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeDevDictation } from '../../scripts/dev-name.mjs';
import {
  Dictation,
  dictationHandlers,
  dictationHelperPath,
  readHelperLine,
  type DictationEvent,
  type HelperProcess,
} from '../dictation.js';

const LANGUAGES = [
  { locale: 'en-US', name: 'English', native: 'English', onDevice: true },
  { locale: 'he-IL', name: 'Hebrew', native: 'עברית', onDevice: false },
];
const READY = { type: 'ready', available: true, locale: 'en-US', language: 'English', onDevice: true, languages: LANGUAGES, keyboard: 'he' };

/** A helper that answers as the Swift one does, driven by the test. */
function fakeHelper(): { spawn: () => HelperProcess; say: (line: object) => void; exit: () => void; sent: string[]; killed: () => boolean } {
  const sent: string[] = [];
  let listener: ((line: string) => void) | null = null;
  let exitListener: (() => void) | null = null;
  let killed = false;
  return {
    sent,
    killed: () => killed,
    say: (line) => listener?.(JSON.stringify(line)),
    exit: () => exitListener?.(),
    spawn: () => ({
      write: (line) => sent.push(line),
      onLine: (next) => {
        listener = next;
        // The Swift helper says ready at once, before any permission.
        queueMicrotask(() => next(JSON.stringify(READY)));
      },
      onExit: (next) => {
        exitListener = next;
      },
      kill: () => {
        killed = true;
      },
    }),
  };
}

describe('finding the helper', () => {
  const where = { packaged: true, resourcesPath: '/Applications/Harbor.app/Contents/Resources', appPath: '/repo/packages/desktop' };

  it('is the one in Resources when packaged, beside the sources in development', () => {
    expect(dictationHelperPath({ ...where, platform: 'darwin', runnable: () => true })).toBe(
      '/Applications/Harbor.app/Contents/Resources/dictation/harbor-dictation'
    );
    expect(dictationHelperPath({ ...where, packaged: false, platform: 'darwin', runnable: () => true })).toBe(
      '/repo/packages/desktop/native/dictation/build/harbor-dictation'
    );
  });

  it('is none when the build has no helper, and none off a Mac', () => {
    expect(dictationHelperPath({ ...where, platform: 'darwin', runnable: () => false })).toBeNull();
    expect(dictationHelperPath({ ...where, platform: 'linux', runnable: () => true })).toBeNull();
    expect(dictationHelperPath({ ...where, platform: 'win32', runnable: () => true })).toBeNull();
  });
});

describe("the helper's lines", () => {
  it('keeps the known messages and drops the rest', () => {
    expect(readHelperLine('{"type":"partial","text":"שלום"}')).toEqual({ type: 'partial', text: 'שלום' });
    expect(readHelperLine('{"type":"level","level":7}')).toEqual({ type: 'level', level: 1 });
    expect(readHelperLine('{"type":"level","level":"loud"}')).toEqual({ type: 'level', level: 0 });
    expect(readHelperLine('{"type":"final","text":42}')).toEqual({ type: 'final', text: '' });
    expect(readHelperLine('{"type":"error"}')).toEqual({ type: 'error', code: 'failed', message: '' });
    expect(readHelperLine('2026-12-12 harbor-dictation[1] No Assistant asset')).toBeNull();
    expect(readHelperLine('{"type":"run","cmd":"rm"}')).toBeNull();
    expect(readHelperLine('null')).toBeNull();
  });

  it('keeps only well-formed languages, and a keyboard that is a language code', () => {
    const read = readHelperLine(
      JSON.stringify({
        ...READY,
        keyboard: 'HEBREW!',
        languages: [...LANGUAGES, { locale: '../../x', name: 'Bad' }, 'nope', { locale: 'fr-FR' }],
      })
    );
    expect(read).toMatchObject({
      type: 'ready',
      keyboard: null,
      languages: [...LANGUAGES, { locale: 'fr-FR', name: 'fr-FR', native: 'fr-FR', onDevice: false }],
    });
    expect(readHelperLine('{"type":"keyboard","language":"he"}')).toEqual({ type: 'keyboard', language: 'he' });
    expect(readHelperLine('{"type":"keyboard","language":"<b>"}')).toBeNull();
  });

  it('cuts very long words', () => {
    const line = JSON.stringify({ type: 'final', text: 'a'.repeat(50_000) });
    const read = readHelperLine(line);
    expect(read?.type === 'final' && read.text.length).toBe(20_000);
  });
});

describe('a dictation session', () => {
  let helper: ReturnType<typeof fakeHelper>;
  let events: DictationEvent[];
  let dictation: Dictation;

  beforeEach(() => {
    helper = fakeHelper();
    events = [];
    dictation = new Dictation({ helper: '/x/harbor-dictation', emit: (event) => events.push(event), spawn: helper.spawn });
  });

  it('says the language and whether it stays on the Mac, starting nothing else', async () => {
    await expect(dictation.status()).resolves.toEqual({
      available: true,
      locale: 'en-US',
      language: 'English',
      onDevice: true,
      languages: LANGUAGES,
      keyboard: 'he',
    });
    expect(helper.sent).toEqual([]);
  });

  it('with no helper, says it is unavailable and never spawns', async () => {
    const spawn = vi.fn();
    const none = new Dictation({ helper: null, emit: () => undefined, spawn });
    await expect(none.status()).resolves.toMatchObject({ available: false });
    await expect(none.start()).resolves.toMatchObject({ ok: false });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('starts, relays partial then final words with its session, and ends', async () => {
    const started = await dictation.start();
    expect(started).toEqual({ ok: true, session: 1 });
    expect(helper.sent).toEqual(['{"cmd":"start"}']);
    helper.say({ type: 'listening' });
    helper.say({ type: 'level', level: 0.4 });
    helper.say({ type: 'partial', text: 'fix the' });
    expect(dictation.stop()).toEqual({ ok: true });
    expect(helper.sent.at(-1)).toBe('{"cmd":"stop"}');
    helper.say({ type: 'final', text: 'Fix the tests.' });
    helper.say({ type: 'end' });
    expect(events).toEqual([
      { kind: 'listening', session: 1 },
      { kind: 'level', session: 1, level: 0.4 },
      { kind: 'partial', session: 1, text: 'fix the' },
      { kind: 'final', session: 1, text: 'Fix the tests.' },
      { kind: 'end', session: 1 },
    ]);
    // Stopping again has nothing to stop.
    expect(dictation.stop()).toEqual({ ok: false });
  });

  it('refuses a second start while listening, and the next session has a new number', async () => {
    await dictation.start();
    await expect(dictation.start()).resolves.toMatchObject({ ok: false });
    expect(dictation.cancel()).toEqual({ ok: true });
    expect(helper.sent.at(-1)).toBe('{"cmd":"cancel"}');
    helper.say({ type: 'end' });
    await expect(dictation.start()).resolves.toEqual({ ok: true, session: 2 });
  });

  it('drops words that arrive with no session open', async () => {
    await dictation.status();
    helper.say({ type: 'partial', text: 'late' });
    expect(events).toEqual([]);
  });

  it('ends the session when the helper dies, and starts a new helper next time', async () => {
    await dictation.start();
    helper.exit();
    expect(events).toEqual([
      { kind: 'error', session: 1, code: 'failed', message: 'Dictation stopped unexpectedly.' },
      { kind: 'end', session: 1 },
    ]);
    await expect(dictation.start()).resolves.toEqual({ ok: true, session: 2 });
  });

  it('starts in the language asked for, and refuses one that is not a locale', async () => {
    await expect(dictation.start('he-IL')).resolves.toEqual({ ok: true, session: 1 });
    expect(helper.sent).toEqual(['{"cmd":"start","locale":"he-IL"}']);
    helper.say({ type: 'end' });
    await expect(dictation.start('he-IL"; rm -rf /')).resolves.toMatchObject({ ok: false });
    await expect(dictation.start(42)).resolves.toMatchObject({ ok: false });
    expect(helper.sent).toHaveLength(1);
  });

  it('passes a keyboard switch on at any time, and a later status has it', async () => {
    await dictation.status();
    helper.say({ type: 'keyboard', language: 'en' });
    expect(events).toEqual([{ kind: 'keyboard', session: 0, language: 'en' }]);
    await expect(dictation.status()).resolves.toMatchObject({ keyboard: 'en' });
  });

  it('kills the helper when the app quits', async () => {
    await dictation.status();
    dictation.close();
    expect(helper.killed()).toBe(true);
  });
});

describe('only the Harbor page may dictate', () => {
  it('refuses every call from another sender, and never reaches the helper', async () => {
    const spawn = vi.fn();
    const dictation = new Dictation({ helper: '/x/harbor-dictation', emit: () => undefined, spawn });
    const handlers = dictationHandlers(dictation, () => false);
    await expect(handlers.status({})).resolves.toEqual({ available: false, why: 'Only the Harbor page can dictate.' });
    await expect(handlers.start({})).resolves.toEqual({ ok: false, error: 'Only the Harbor page can dictate.' });
    expect(handlers.stop({})).toEqual({ ok: false });
    expect(handlers.cancel({})).toEqual({ ok: false });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('answers the Harbor page', async () => {
    const helper = fakeHelper();
    const dictation = new Dictation({ helper: '/x/harbor-dictation', emit: () => undefined, spawn: helper.spawn });
    const trusted = vi.fn((event: { page: boolean }) => event.page);
    const handlers = dictationHandlers(dictation, trusted);
    await expect(handlers.start({ page: true })).resolves.toEqual({ ok: true, session: 1 });
    expect(handlers.stop({ page: false })).toEqual({ ok: false });
    expect(handlers.stop({ page: true })).toEqual({ ok: true });
    expect(trusted).toHaveBeenCalledTimes(3);
  });
});

describe.runIf(process.platform === 'darwin')("the dev Electron's speech prompt", () => {
  let dir = '';
  let plist = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-dev-dictation-'));
    plist = join(dir, 'Info.plist');
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleName</key><string>Electron</string></dict></plist>
`
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds the speech recognition words once, and refuses a plist outside Electron', () => {
    expect(describeDevDictation(plist, { allowOutside: true })).toEqual(['NSSpeechRecognitionUsageDescription']);
    expect(describeDevDictation(plist, { allowOutside: true })).toEqual([]);
    expect(
      execFileSync('plutil', ['-extract', 'NSSpeechRecognitionUsageDescription', 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim()
    ).toBe('Harbor turns what you say into text in the reply box.');
    expect(() => describeDevDictation(plist)).toThrow(/not inside node_modules\/electron/);
  });
});
