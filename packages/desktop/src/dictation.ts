// Dictation in the reply box on the Threads page: speech to text on this Mac.
//
// The words come from a small Swift helper (native/dictation/HarborDictation.swift)
// that listens with Apple's Speech framework, on the Mac itself whenever the language allows. This process starts
// it on the first ask, keeps it while the app runs (idle, it holds no microphone),
// and talks to it in JSON lines: commands in, words out. Its words go to the page
// as `DictationEvent`s.
//
// The helper ships only in a Mac build made with Xcode (scripts/build.mjs). With no
// helper, `status` says so and the page shows no mic button: nothing else changes.

import { spawn as spawnChild } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/** Where the helper lies: in the app's Resources when packaged, beside the sources in development. */
export function dictationHelperPath(where: {
  platform: string;
  packaged: boolean;
  resourcesPath: string;
  appPath: string;
  /** Tests pass their own; it says whether a file exists and runs. */
  runnable?: (path: string) => boolean;
}): string | null {
  if (where.platform !== 'darwin') return null;
  const path = where.packaged
    ? join(where.resourcesPath, 'dictation', 'harbor-dictation')
    : join(where.appPath, 'native', 'dictation', 'build', 'harbor-dictation');
  const runnable = where.runnable ?? isRunnable;
  return runnable(path) ? path : null;
}

function isRunnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether this Mac can dictate, and in which language. */
/** One language this Mac can dictate in. */
export interface DictationLanguage {
  /** BCP 47, `he-IL`. */
  locale: string;
  /** In the person's own language: `Hebrew`. */
  name: string;
  /** In itself: `עברית`. */
  native: string;
  /** False when Apple's servers turn this language's speech into text. */
  onDevice: boolean;
}

export type DictationStatus =
  | {
      available: true;
      /** The default language: the system's first that dictation supports. */
      locale: string;
      /** The default language's name, in the person's own language. */
      language: string;
      onDevice: boolean;
      /** Every language offered, the person's own first (system languages and keyboards). */
      languages: DictationLanguage[];
      /** The language of the keyboard's input source now (`he`), when known. */
      keyboard: string | null;
    }
  | { available: false; why: string };

export type DictationStartReply = { ok: true; session: number } | { ok: false; error: string };
export type DictationReply = { ok: boolean };

/** What the page hears, each tagged with the session `start` returned. */
export type DictationEvent =
  | { kind: 'listening'; session: number }
  | { kind: 'level'; session: number; level: number }
  | { kind: 'partial'; session: number; text: string }
  | { kind: 'final'; session: number; text: string }
  | { kind: 'error'; session: number; code: string; message: string }
  | { kind: 'end'; session: number }
  /** The person switched keyboards; outside any session, so `session` is 0. */
  | { kind: 'keyboard'; session: 0; language: string };

/** The parts of a child process this module uses. */
export interface HelperProcess {
  write(line: string): void;
  onLine(listener: (line: string) => void): void;
  onExit(listener: () => void): void;
  kill(): void;
}

export type SpawnHelper = (path: string) => HelperProcess;

const spawnHelper: SpawnHelper = (path) => {
  const child = spawnChild(path, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  // A helper that died leaves a closed pipe: a late write must not throw in main.
  child.stdin.on('error', () => undefined);
  return {
    write: (line) => {
      if (child.stdin.writable) child.stdin.write(`${line}\n`);
    },
    onLine: (listener) => {
      lines.on('line', listener);
    },
    onExit: (listener) => {
      child.on('exit', listener);
      child.on('error', listener);
    },
    kill: () => {
      child.stdin.end();
      child.kill();
    },
  };
};

/** Words longer than this are cut: a reply box, not a book. */
const MAX_TEXT = 20_000;
const READY_WAIT_MS = 5_000;

const NO_HELPER = 'Dictation needs the Harbor app for Mac, built with it.';

type HelperMessage =
  | {
      type: 'ready';
      available: boolean;
      locale: string;
      language: string;
      onDevice: boolean;
      languages: DictationLanguage[];
      keyboard: string | null;
    }
  | { type: 'keyboard'; language: string }
  | { type: 'listening' }
  | { type: 'level'; level: number }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  | { type: 'error'; code: string; message: string }
  | { type: 'end' };

const str = (value: unknown, max = MAX_TEXT): string => (typeof value === 'string' ? value.slice(0, max) : '');

/** A locale tag as the helper takes it: `he-IL`, `zh-Hant-TW`. */
const LOCALE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/;
const isLocale = (value: unknown): value is string => typeof value === 'string' && LOCALE.test(value);
/** A language code: `he`. */
const LANGUAGE = /^[a-z]{2,3}$/;

function readLanguages(value: unknown): DictationLanguage[] {
  if (!Array.isArray(value)) return [];
  const languages: DictationLanguage[] = [];
  for (const item of value.slice(0, 200)) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    if (!isLocale(entry.locale)) continue;
    languages.push({
      locale: entry.locale,
      name: str(entry.name, 64) || entry.locale,
      native: str(entry.native, 64) || str(entry.name, 64) || entry.locale,
      onDevice: entry.onDevice === true,
    });
  }
  return languages;
}

/** One line from the helper, checked: anything else is dropped. */
export function readHelperLine(line: string): HelperMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const message = value as Record<string, unknown>;
  switch (message.type) {
    case 'ready':
      return {
        type: 'ready',
        available: message.available === true,
        locale: str(message.locale, 64),
        language: str(message.language, 64),
        onDevice: message.onDevice === true,
        languages: readLanguages(message.languages),
        keyboard: typeof message.keyboard === 'string' && LANGUAGE.test(message.keyboard) ? message.keyboard : null,
      };
    case 'keyboard':
      return typeof message.language === 'string' && LANGUAGE.test(message.language)
        ? { type: 'keyboard', language: message.language }
        : null;
    case 'listening':
    case 'end':
      return { type: message.type };
    case 'level': {
      const level = typeof message.level === 'number' && Number.isFinite(message.level) ? message.level : 0;
      return { type: 'level', level: Math.max(0, Math.min(1, level)) };
    }
    case 'partial':
    case 'final':
      return { type: message.type, text: str(message.text) };
    case 'error':
      return { type: 'error', code: str(message.code, 64) || 'failed', message: str(message.message, 500) };
    default:
      return null;
  }
}

/** The helper, started on the first ask and kept while the app runs. */
export class Dictation {
  private readonly helper: string | null;
  private readonly emit: (event: DictationEvent) => void;
  private readonly spawn: SpawnHelper;
  private process: HelperProcess | null = null;
  private ready: Promise<DictationStatus> | null = null;
  private session = 0;
  /** True from `start` until the helper says `end`. */
  private active = false;
  /** The keyboard's language as last heard, so a page that asks later gets the current one. */
  private keyboard: string | null = null;

  constructor(options: { helper: string | null; emit: (event: DictationEvent) => void; spawn?: SpawnHelper }) {
    this.helper = options.helper;
    this.emit = options.emit;
    this.spawn = options.spawn ?? spawnHelper;
  }

  /** Whether the page may show the mic. Starts the helper; asks for no permission. */
  async status(): Promise<DictationStatus> {
    const status = await this.started();
    return status.available ? { ...status, keyboard: this.keyboard ?? status.keyboard } : status;
  }

  private started(): Promise<DictationStatus> {
    if (this.helper === null) return Promise.resolve({ available: false, why: NO_HELPER });
    if (this.ready) return this.ready;
    const helper = this.helper;
    this.ready = new Promise<DictationStatus>((resolve) => {
      let answered = false;
      const answer = (status: DictationStatus): void => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        resolve(status);
      };
      let child: HelperProcess | null = null;
      const timer = setTimeout(() => {
        answer({ available: false, why: 'Dictation did not start in time.' });
        const slow = child;
        this.reset();
        slow?.kill();
      }, READY_WAIT_MS);
      try {
        child = this.spawn(helper);
      } catch {
        answer({ available: false, why: 'Dictation could not start on this Mac.' });
        this.ready = null;
        return;
      }
      const started = child;
      this.process = started;
      started.onLine((line) => {
        const message = readHelperLine(line);
        if (message === null) return;
        if (message.type === 'ready') {
          answer(
            message.available
              ? {
                  available: true,
                  locale: message.locale,
                  language: message.language,
                  onDevice: message.onDevice,
                  languages: message.languages,
                  keyboard: message.keyboard,
                }
              : { available: false, why: 'Dictation is not available on this Mac.' }
          );
          return;
        }
        if (message.type === 'keyboard') {
          this.keyboard = message.language;
          this.emit({ kind: 'keyboard', session: 0, language: message.language });
          return;
        }
        this.relay(message);
      });
      started.onExit(() => {
        if (this.process !== started) return;
        answer({ available: false, why: 'Dictation stopped on this Mac.' });
        // A helper that died mid-session ends that session; the next ask starts a new helper.
        if (this.active) {
          this.active = false;
          this.emit({ kind: 'error', session: this.session, code: 'failed', message: 'Dictation stopped unexpectedly.' });
          this.emit({ kind: 'end', session: this.session });
        }
        this.process = null;
        this.ready = null;
      });
    });
    return this.ready;
  }

  /**
   * Listen, in `locale` when given (one of `status().languages`), else the default.
   * The first time, macOS asks for the microphone and speech recognition.
   */
  async start(locale?: unknown): Promise<DictationStartReply> {
    if (locale !== undefined && locale !== null && !isLocale(locale)) {
      return { ok: false, error: 'Dictation does not know that language.' };
    }
    const status = await this.status();
    if (!status.available) return { ok: false, error: status.why };
    if (this.process === null) return { ok: false, error: 'Dictation stopped on this Mac.' };
    if (this.active) return { ok: false, error: 'Dictation is already listening.' };
    this.session += 1;
    this.active = true;
    this.process.write(JSON.stringify(isLocale(locale) ? { cmd: 'start', locale } : { cmd: 'start' }));
    return { ok: true, session: this.session };
  }

  /** Stop listening: the final words follow as a `final` event, then `end`. */
  stop(): DictationReply {
    if (!this.active || this.process === null) return { ok: false };
    this.process.write(JSON.stringify({ cmd: 'stop' }));
    return { ok: true };
  }

  /** Stop listening and drop the words. */
  cancel(): DictationReply {
    if (!this.active || this.process === null) return { ok: false };
    this.process.write(JSON.stringify({ cmd: 'cancel' }));
    return { ok: true };
  }

  /** The app is quitting: the helper goes with it. */
  close(): void {
    const child = this.process;
    this.reset();
    child?.kill();
  }

  private reset(): void {
    this.process = null;
    this.ready = null;
    this.active = false;
  }

  private relay(message: Exclude<HelperMessage, { type: 'ready' } | { type: 'keyboard' }>): void {
    // Words with no session open (a late line after a cancel) go nowhere.
    if (!this.active) return;
    const session = this.session;
    switch (message.type) {
      case 'listening':
        this.emit({ kind: 'listening', session });
        return;
      case 'level':
        this.emit({ kind: 'level', session, level: message.level });
        return;
      case 'partial':
        this.emit({ kind: 'partial', session, text: message.text });
        return;
      case 'final':
        this.emit({ kind: 'final', session, text: message.text });
        return;
      case 'error':
        this.emit({ kind: 'error', session, code: message.code, message: message.message });
        return;
      case 'end':
        this.active = false;
        this.emit({ kind: 'end', session });
        return;
    }
  }
}

export interface DictationHandlers<E> {
  status(event: E): Promise<DictationStatus>;
  start(event: E, locale?: unknown): Promise<DictationStartReply>;
  stop(event: E): DictationReply;
  cancel(event: E): DictationReply;
}

/** Only the Harbor page may listen: every call checks the sender first. */
export function dictationHandlers<E>(dictation: Dictation, trusted: (event: E) => boolean): DictationHandlers<E> {
  return {
    status: (event: E): Promise<DictationStatus> =>
      trusted(event) ? dictation.status() : Promise.resolve({ available: false, why: 'Only the Harbor page can dictate.' }),
    start: (event: E, locale?: unknown): Promise<DictationStartReply> =>
      trusted(event) ? dictation.start(locale) : Promise.resolve({ ok: false, error: 'Only the Harbor page can dictate.' }),
    stop: (event: E): DictationReply => (trusted(event) ? dictation.stop() : { ok: false }),
    cancel: (event: E): DictationReply => (trusted(event) ? dictation.cancel() : { ok: false }),
  };
}
