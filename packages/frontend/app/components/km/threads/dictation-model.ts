/**
 * Dictation in the reply box: the state it goes through, the words it puts in
 * the box, the key that starts it, and the one-time consent. Pure, so each
 * piece is tested on its own; `use-dictation.ts` wires it to the desktop app.
 *
 * The speech itself is turned into text by the desktop app's helper
 * (`packages/desktop/src/dictation.ts`), on this Mac whenever the language
 * allows. The keys: Cmd+Shift+D (tap to start or stop, hold past 300 ms to
 * talk), Esc to cancel, Enter to finish and send, and Cmd+Shift+L in the box
 * to switch between the person's two main languages.
 *
 * AI cleanup of the words is left out: it would cost a model call each time.
 * `cleanDictation` is the seam where it would go.
 */

// ------------------------------------------------------------ the bridge

/** One language this Mac can dictate in. */
export interface DictationLanguage {
  /** BCP 47: `he-IL`. */
  locale: string;
  /** In the person's own language: `Hebrew`. */
  name: string;
  /** In itself: `עברית`. */
  native: string;
  /** False when Apple's speech service, not this Mac, turns the speech into text. */
  onDevice: boolean;
}

/** Whether this Mac can dictate, as the desktop app answers. */
export type DictationStatus =
  | {
      available: true;
      locale: string;
      language: string;
      onDevice: boolean;
      /** The person's own languages first (system languages, then keyboards), then the rest. */
      languages?: DictationLanguage[];
      /** The keyboard's language now (`he`), when known. */
      keyboard?: string | null;
    }
  | { available: false; why: string };

/** What the desktop app sends while dictating, tagged with the session that asked. */
export type DictationEvent =
  | { kind: "listening"; session: number }
  | { kind: "level"; session: number; level: number }
  | { kind: "partial"; session: number; text: string }
  | { kind: "final"; session: number; text: string }
  | { kind: "error"; session: number; code: string; message: string }
  | { kind: "end"; session: number }
  /** The person switched keyboards (outside any session). */
  | { kind: "keyboard"; session: 0; language: string };

/** The part of `window.harbor` dictation uses; absent in a browser, off a Mac, and in an app from before it. */
export interface DictationBridge {
  dictationStatus?: () => Promise<DictationStatus>;
  startDictation?: (
    locale?: string,
  ) => Promise<{ ok: true; session: number } | { ok: false; error: string }>;
  stopDictation?: () => Promise<{ ok: boolean }>;
  cancelDictation?: () => Promise<{ ok: boolean }>;
  onDictationEvent?: (listener: (event: DictationEvent) => void) => () => void;
}

export function dictationBridge(): DictationBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as DictationBridge | undefined) ?? null;
}

// ------------------------------------------------------------ the state

export type DictationPhase =
  | "idle"
  /** The first press: the consent line is showing. */
  | "consent"
  /** Asked to listen; macOS may be asking for a permission. */
  | "starting"
  | "listening"
  /** Stopped; the final words are on their way. */
  | "finishing";

export interface DictationState {
  phase: DictationPhase;
  /** The desktop app's session, once it has answered. */
  session: number | null;
  /** The words so far, shown grey until they are final. */
  partial: string;
  /** The microphone's level, 0 to 1. */
  level: number;
  /** Why the last try did not work, in the person's words. */
  error: string | null;
  /** Enter was pressed while listening: send once the words are in. */
  sendAfter: boolean;
}

export const DICTATION_IDLE: DictationState = {
  phase: "idle",
  session: null,
  partial: "",
  level: 0,
  error: null,
  sendAfter: false,
};

export type DictationAction =
  | { type: "ask-consent" }
  | { type: "start" }
  | { type: "started"; session: number }
  | { type: "failed"; error: string }
  | { type: "stop"; send: boolean }
  | { type: "cancel" }
  | { type: "event"; event: DictationEvent }
  | { type: "clear-error" };

/** True while dictation writes into the box: Esc or a typed key stops it, keeping the words. */
export function dictating(state: DictationState): boolean {
  return (
    state.phase === "starting" ||
    state.phase === "listening" ||
    state.phase === "finishing"
  );
}

export function dictationReducer(
  state: DictationState,
  action: DictationAction,
): DictationState {
  switch (action.type) {
    case "ask-consent":
      return state.phase === "idle"
        ? { ...DICTATION_IDLE, phase: "consent" }
        : state;
    case "start":
      return state.phase === "idle" || state.phase === "consent"
        ? { ...DICTATION_IDLE, phase: "starting" }
        : state;
    case "started":
      return state.phase === "starting" || state.phase === "listening"
        ? { ...state, session: action.session }
        : state;
    case "failed":
      return { ...DICTATION_IDLE, error: action.error };
    case "stop":
      if (state.phase === "listening")
        return {
          ...state,
          phase: "finishing",
          sendAfter: action.send,
          level: 0,
        };
      // Nothing heard yet: stopping is cancelling.
      if (state.phase === "starting" || state.phase === "consent")
        return DICTATION_IDLE;
      return state;
    case "cancel":
      return state.phase === "idle" ? state : DICTATION_IDLE;
    case "clear-error":
      return state.error === null ? state : { ...state, error: null };
    case "event":
      return eventReduce(state, action.event);
  }
}

function eventReduce(
  state: DictationState,
  event: DictationEvent,
): DictationState {
  if (!dictating(state)) return state;
  // Another session's words (a late line from one already cancelled) go nowhere.
  if (state.session !== null && event.session !== state.session) return state;
  const session = event.session;
  switch (event.kind) {
    case "listening":
      return state.phase === "starting"
        ? { ...state, session, phase: "listening" }
        : { ...state, session };
    case "level":
      return state.phase === "listening"
        ? { ...state, session, level: event.level }
        : state;
    case "partial":
      return { ...state, session, partial: event.text };
    case "final":
      // The words leave the state here: the box takes them (`use-dictation.ts`).
      return { ...state, session, partial: "" };
    case "error":
      return {
        ...state,
        session,
        error: event.message || "Dictation stopped.",
      };
    case "end":
      return { ...DICTATION_IDLE, error: state.error };
    case "keyboard":
      return state;
  }
}

// ------------------------------------------------------------ the language

/** The language part of a locale: `he` for `he-IL`. */
export function languageOf(locale: string): string {
  const code = locale.toLowerCase().split(/[-_]/)[0] ?? "";
  return code === "iw" ? "he" : code;
}

/** The languages offered: the desktop app's list, or its one default language. */
export function offeredLanguages(
  status: DictationStatus | null,
): DictationLanguage[] {
  if (!status?.available) return [];
  if (status.languages && status.languages.length > 0) return status.languages;
  return [
    {
      locale: status.locale,
      name: status.language,
      native: status.language,
      onDevice: status.onDevice,
    },
  ];
}

/** The offered language that matches `wanted`: the same locale, else the same language. */
export function findLanguage(
  languages: readonly DictationLanguage[],
  wanted: string | null | undefined,
): DictationLanguage | null {
  if (!wanted) return null;
  const exact = languages.find(
    (language) => language.locale.toLowerCase() === wanted.toLowerCase(),
  );
  if (exact) return exact;
  const code = languageOf(wanted);
  return (
    languages.find((language) => languageOf(language.locale) === code) ?? null
  );
}

/**
 * The language to listen in: the one the person last used, else the keyboard's
 * (typing Hebrew says Hebrew is spoken), else the system's first.
 */
export function chooseLanguage(
  languages: readonly DictationLanguage[],
  remembered: string | null,
  keyboard: string | null | undefined,
): DictationLanguage | null {
  return (
    findLanguage(languages, remembered) ??
    findLanguage(languages, keyboard) ??
    languages[0] ??
    null
  );
}

/** The other of the person's two main languages (the first two offered). */
export function otherLanguage(
  languages: readonly DictationLanguage[],
  current: DictationLanguage | null,
): DictationLanguage | null {
  const [first, second] = languages;
  if (!first || !second) return null;
  return current && languageOf(current.locale) === languageOf(first.locale)
    ? second
    : first;
}

/** A short label for the chip: `EN`, and two letters of its own script for others: `עב`. */
export function languageLabel(language: DictationLanguage): string {
  const code = languageOf(language.locale);
  if (code === "ar") return "عر";
  const letters = Array.from(language.native.replace(/\s/g, ""));
  const latin =
    letters.length === 0 || /^[A-Za-z\u00C0-\u024F]/.test(letters[0] ?? "");
  return latin ? code.toUpperCase() : letters.slice(0, 2).join("");
}

/** Cmd+Shift+L in the box: switch between the two main languages. Nothing else in Harbor uses it. */
export const LANGUAGE_KEYS = ["Cmd", "Shift", "L"] as const;

export function isLanguageKey(event: {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    !event.altKey &&
    (event.code === "KeyL" || event.key.toLowerCase() === "l")
  );
}

// ------------------------------------------------------------ the words

/**
 * The seam for AI cleanup of the words (filler words, punctuation, a
 * misheard name) with a model call. Off: it costs a call each time. Today it only trims.
 */
export function cleanDictation(words: string): string {
  return words.trim();
}

/**
 * The box's words with dictated ones put in at the cursor, a space either
 * side where the words would otherwise touch, and the cursor after them.
 */
export function insertDictation(
  text: string,
  start: number,
  end: number,
  words: string,
): { text: string; caret: number } {
  const said = cleanDictation(words);
  const from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  if (said === "") return { text, caret: to };
  const before = text.slice(0, from);
  const after = text.slice(to);
  const lead = before !== "" && !/\s$/.test(before) ? " " : "";
  const trail = after !== "" && !/^\s/.test(after) ? " " : "";
  const placed = `${lead}${said}${trail}`;
  return {
    text: before + placed + after,
    caret: before.length + lead.length + said.length,
  };
}

// ------------------------------------------------------------ the key

/** Cmd+Shift+D: nothing else in Harbor uses it. */
export const DICTATION_KEYS = ["Cmd", "Shift", "D"] as const;
/** Held this long, the key is push to talk: letting go stops. A tap toggles. */
export const HOLD_MS = 300;

export function isDictationKey(event: {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    !event.altKey &&
    (event.code === "KeyD" || event.key.toLowerCase() === "d")
  );
}

/**
 * Whether a key coming up lets go of the held shortcut: the D itself, or any of
 * its modifiers, since a Mac does not always report the letter's release while
 * Cmd is still down.
 */
export function releasesHold(
  event: { key: string; code: string },
  heldCode: string,
): boolean {
  return (
    event.code === heldCode ||
    event.key === "Meta" ||
    event.key === "Control" ||
    event.key === "Shift"
  );
}

/** Letting go of a held key ends push to talk only after `HOLD_MS`. */
export function finishesOnRelease(heldMs: number): boolean {
  return heldMs >= HOLD_MS;
}

// ------------------------------------------------------------ consent

/** Asked once for languages turned into text on this Mac, and once more for any that are not. */
const CONSENT_KEY = "harbor:dictation-consent:v1";
const AWAY_CONSENT_KEY = "harbor:dictation-consent-away:v1";

const consentKey = (onDevice: boolean): string =>
  onDevice ? CONSENT_KEY : AWAY_CONSENT_KEY;

export function readDictationConsent(onDevice = true): boolean {
  try {
    return window.localStorage.getItem(consentKey(onDevice)) === "yes";
  } catch {
    return false;
  }
}

export function saveDictationConsent(onDevice = true): void {
  try {
    window.localStorage.setItem(consentKey(onDevice), "yes");
  } catch {
    // Private storage off: the line shows again next time, nothing else changes.
  }
}

/** The first-use line: what is heard, and where it is turned into text. */
export function consentWords(language: DictationLanguage | null): string {
  const heard =
    "Harbor hears you only while the mic is on, and keeps no recording.";
  if (language && !language.onDevice) {
    const name = language.name || "This language";
    return `${heard} ${name} is turned into text by Apple's speech service, not on this Mac. macOS asks for the microphone and speech recognition next.`;
  }
  return `${heard} Your words are turned into text on this Mac. macOS asks for the microphone and speech recognition next.`;
}
