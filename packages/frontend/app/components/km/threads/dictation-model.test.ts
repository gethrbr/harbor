import { afterEach, describe, expect, it } from "vitest";

import {
  chooseLanguage,
  consentWords,
  DICTATION_IDLE,
  type DictationAction,
  dictationReducer,
  type DictationState,
  type DictationLanguage,
  findLanguage,
  finishesOnRelease,
  insertDictation,
  isDictationKey,
  isLanguageKey,
  languageLabel,
  offeredLanguages,
  otherLanguage,
  readDictationConsent,
  releasesHold,
  saveDictationConsent,
} from "./dictation-model";

const run = (
  actions: DictationAction[],
  from: DictationState = DICTATION_IDLE,
): DictationState => actions.reduce(dictationReducer, from);

const event = (
  e: Extract<DictationAction, { type: "event" }>["event"],
): DictationAction => ({ type: "event", event: e });

describe("the dictation state machine", () => {
  it("goes idle, starting, listening, finishing and back to idle", () => {
    let state = run([{ type: "start" }]);
    expect(state.phase).toBe("starting");
    state = run([{ type: "started", session: 3 }], state);
    expect(state).toMatchObject({ phase: "starting", session: 3 });
    state = run(
      [
        event({ kind: "listening", session: 3 }),
        event({ kind: "level", session: 3, level: 0.5 }),
        event({ kind: "partial", session: 3, text: "fix the" }),
      ],
      state,
    );
    expect(state).toMatchObject({
      phase: "listening",
      partial: "fix the",
      level: 0.5,
    });
    state = run([{ type: "stop", send: false }], state);
    expect(state).toMatchObject({ phase: "finishing", level: 0 });
    state = run(
      [event({ kind: "final", session: 3, text: "Fix the tests." })],
      state,
    );
    expect(state.partial).toBe("");
    state = run([event({ kind: "end", session: 3 })], state);
    expect(state).toEqual(DICTATION_IDLE);
  });

  it("shows consent first when asked, and a second start does nothing", () => {
    const asked = run([{ type: "ask-consent" }]);
    expect(asked.phase).toBe("consent");
    expect(run([{ type: "start" }], asked).phase).toBe("starting");
    const listening = run([
      { type: "start" },
      event({ kind: "listening", session: 1 }),
    ]);
    expect(run([{ type: "start" }], listening)).toBe(listening);
  });

  it("cancels from any phase, and stopping before a word is heard is cancelling", () => {
    const listening = run([
      { type: "start" },
      event({ kind: "listening", session: 1 }),
      event({ kind: "partial", session: 1, text: "drop me" }),
    ]);
    expect(run([{ type: "cancel" }], listening)).toEqual(DICTATION_IDLE);
    expect(run([{ type: "start" }, { type: "stop", send: true }])).toEqual(
      DICTATION_IDLE,
    );
  });

  it("remembers that Enter asked to send", () => {
    const state = run([
      { type: "start" },
      event({ kind: "listening", session: 1 }),
      { type: "stop", send: true },
    ]);
    expect(state.sendAfter).toBe(true);
  });

  it("ignores another session's words, and words after the end", () => {
    const listening = run([
      { type: "start" },
      { type: "started", session: 2 },
      event({ kind: "listening", session: 2 }),
    ]);
    expect(
      run([event({ kind: "partial", session: 1, text: "old" })], listening)
        .partial,
    ).toBe("");
    expect(run([event({ kind: "partial", session: 2, text: "late" })])).toEqual(
      DICTATION_IDLE,
    );
  });

  it("keeps the helper's error past the end, and a failed start says why", () => {
    const state = run([
      { type: "start" },
      event({ kind: "listening", session: 1 }),
      event({
        kind: "error",
        session: 1,
        code: "microphone-denied",
        message: "Harbor cannot use the microphone.",
      }),
      event({ kind: "end", session: 1 }),
    ]);
    expect(state).toMatchObject({
      phase: "idle",
      error: "Harbor cannot use the microphone.",
    });
    expect(run([{ type: "clear-error" }], state).error).toBeNull();
    expect(
      run([{ type: "start" }, { type: "failed", error: "Restart Harbor." }]),
    ).toMatchObject({ phase: "idle", error: "Restart Harbor." });
  });
});

describe("putting the words in the box", () => {
  it("goes in at the cursor with a space either side where words would touch", () => {
    expect(insertDictation("fix the", 7, 7, " build ")).toEqual({
      text: "fix the build",
      caret: 13,
    });
    expect(insertDictation("fix tests", 4, 4, "the")).toEqual({
      text: "fix the tests",
      caret: 7,
    });
    expect(insertDictation("", 0, 0, "שלום עולם")).toEqual({
      text: "שלום עולם",
      caret: 9,
    });
  });

  it("replaces a selection, and nothing said changes nothing", () => {
    expect(insertDictation("fix OLD now", 4, 7, "the")).toEqual({
      text: "fix the now",
      caret: 7,
    });
    expect(insertDictation("keep", 4, 4, "   ")).toEqual({
      text: "keep",
      caret: 4,
    });
  });

  it("keeps a cursor past the end inside the words", () => {
    expect(insertDictation("ab", 10, 10, "c")).toEqual({
      text: "ab c",
      caret: 4,
    });
  });
});

describe("the dictation key", () => {
  const press = (over: Partial<Parameters<typeof isDictationKey>[0]>) =>
    isDictationKey({
      key: "d",
      code: "KeyD",
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      ...over,
    });

  it("is Cmd+Shift+D (Ctrl on other systems), nothing else", () => {
    expect(press({})).toBe(true);
    expect(press({ metaKey: false, ctrlKey: true })).toBe(true);
    expect(press({ shiftKey: false })).toBe(false);
    expect(press({ altKey: true })).toBe(false);
    expect(press({ metaKey: false })).toBe(false);
    expect(press({ key: "s", code: "KeyS" })).toBe(false);
    // A Hebrew layout still has the D key's code.
    expect(press({ key: "ג", code: "KeyD" })).toBe(true);
  });

  it("is let go by the D or any of its modifiers coming up", () => {
    expect(releasesHold({ key: "d", code: "KeyD" }, "KeyD")).toBe(true);
    expect(releasesHold({ key: "Meta", code: "MetaLeft" }, "KeyD")).toBe(true);
    expect(releasesHold({ key: "a", code: "KeyA" }, "KeyD")).toBe(false);
  });

  it("is push to talk only when held", () => {
    expect(finishesOnRelease(120)).toBe(false);
    expect(finishesOnRelease(450)).toBe(true);
  });
});

const EN: DictationLanguage = {
  locale: "en-US",
  name: "English",
  native: "English",
  onDevice: true,
};
const HE: DictationLanguage = {
  locale: "he-IL",
  name: "Hebrew",
  native: "עברית",
  onDevice: false,
};
const FR: DictationLanguage = {
  locale: "fr-FR",
  name: "French",
  native: "français",
  onDevice: false,
};
const MINE = [EN, HE, FR];

describe("the dictation language", () => {
  it("is the one last used, else the keyboard's, else the system's first", () => {
    expect(chooseLanguage(MINE, "fr-FR", "he")).toBe(FR);
    expect(chooseLanguage(MINE, null, "he")).toBe(HE);
    expect(chooseLanguage(MINE, null, null)).toBe(EN);
    // A remembered one this Mac no longer offers falls through.
    expect(chooseLanguage(MINE, "ja-JP", "he")).toBe(HE);
    expect(chooseLanguage([], "he-IL", "he")).toBeNull();
  });

  it("matches a locale, else its language, and the old Hebrew code", () => {
    expect(findLanguage(MINE, "HE-il")).toBe(HE);
    expect(findLanguage(MINE, "en-GB")).toBe(EN);
    expect(findLanguage(MINE, "iw")).toBe(HE);
    expect(findLanguage(MINE, null)).toBeNull();
  });

  it("switches between the first two, from any of them", () => {
    expect(otherLanguage(MINE, EN)).toBe(HE);
    expect(otherLanguage(MINE, HE)).toBe(EN);
    expect(otherLanguage(MINE, FR)).toBe(EN);
    expect(otherLanguage([EN], EN)).toBeNull();
  });

  it("labels the chip short, in the language's own script", () => {
    expect(languageLabel(EN)).toBe("EN");
    expect(languageLabel(HE)).toBe("עב");
    expect(languageLabel(FR)).toBe("FR");
  });

  it("takes the one default from an app that sends no list", () => {
    expect(
      offeredLanguages({
        available: true,
        locale: "en-US",
        language: "English",
        onDevice: true,
      }),
    ).toEqual([EN]);
    expect(offeredLanguages({ available: false, why: "no" })).toEqual([]);
  });

  it("switches on Cmd+Shift+L, and a Hebrew layout still has the L key's code", () => {
    const press = {
      key: "l",
      code: "KeyL",
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
    };
    expect(isLanguageKey(press)).toBe(true);
    expect(isLanguageKey({ ...press, key: "ך" })).toBe(true);
    expect(isLanguageKey({ ...press, shiftKey: false })).toBe(false);
    expect(isLanguageKey({ ...press, altKey: true })).toBe(false);
  });
});

describe("consent", () => {
  afterEach(() => window.localStorage.clear());

  it("is asked once on this Mac, and once more for a language that is not", () => {
    expect(readDictationConsent()).toBe(false);
    saveDictationConsent(true);
    expect(readDictationConsent(true)).toBe(true);
    expect(readDictationConsent(false)).toBe(false);
    saveDictationConsent(false);
    expect(readDictationConsent(false)).toBe(true);
  });

  it("says where the words are turned into text", () => {
    expect(consentWords(EN)).toMatch(/on this Mac/);
    const away = consentWords(HE);
    expect(away).toMatch(
      /Hebrew is turned into text by Apple's speech service, not on this Mac/,
    );
    for (const words of [away, consentWords(null)]) {
      expect(words).not.toMatch(/—/);
      expect(words).toMatch(/keeps no recording/);
    }
  });
});
