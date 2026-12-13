/**
 * Dictation for one reply box: asks the desktop app whether this Mac can
 * dictate, starts and stops it, hears its words, and owns its keys:
 * Cmd+Shift+D (tap to start or stop, hold past 300 ms to talk), Esc (stop,
 * keeping the words) and, in the box, Cmd+Shift+L (switch language). The
 * words go into the box as they are heard, so the person sees them land where
 * they will be edited and sent.
 *
 * The language: the one the person last used (kept in chat-prefs), else the
 * keyboard's, else the system's first. Switching keyboards switches it too.
 *
 * With no desktop app, an app from before dictation, a build without the
 * helper or a Mac whose language it cannot take, `available` stays false and
 * the box shows no mic: nothing else changes.
 */
import { type RefObject, useEffect, useReducer, useRef, useState } from "react";

import {
  readChatPrefs,
  writeChatPrefs,
} from "@/components/km/threads/chat-prefs";
import {
  chooseLanguage,
  DICTATION_IDLE,
  type DictationLanguage,
  dictating,
  dictationBridge,
  dictationReducer,
  type DictationState,
  type DictationStatus,
  findLanguage,
  finishesOnRelease,
  isDictationKey,
  isLanguageKey,
  offeredLanguages,
  otherLanguage,
  readDictationConsent,
  releasesHold,
  saveDictationConsent,
} from "@/components/km/threads/dictation-model";
import { isOverlayOpen } from "@/lib/keyboard";

export interface Dictation {
  /** Show the mic: this Mac can dictate into this box. */
  available: boolean;
  status: DictationStatus | null;
  state: DictationState;
  /** True while the box belongs to dictation. */
  active: boolean;
  /** The mic button: start, or stop and keep the words. */
  toggle(): void;
  /** Stop listening; `send` sends the box once the words are in (Enter). */
  stop(send?: boolean): void;
  /** Stop and drop the words (Esc). */
  cancel(): void;
  /** The consent line's answer. */
  consent(yes: boolean): void;
  /** The language it listens in, and every one offered (the person's own first). */
  language: DictationLanguage | null;
  languages: DictationLanguage[];
  /** Listen in this language from now on. */
  setLanguage(locale: string): void;
  /** Switch between the person's two main languages. */
  switchLanguage(): void;
}

const ERROR_SHOWN_MS = 6000;

/** The boxes with a mic, newest last: with no box focused, the newest takes the key. */
const boxes: symbol[] = [];

/**
 * Whether a key pressed now is this box's. Never while a dialog is open or the
 * terminal has the keys; always while it dictates or has the cursor; never
 * while another reply box has it; otherwise the newest box's.
 */
function ownsKeys(
  id: symbol,
  field: HTMLElement | null,
  busy: boolean,
): boolean {
  if (isOverlayOpen()) return false;
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && focused.closest(".xterm")) return false;
  if (busy || (field !== null && focused === field)) return true;
  if (focused instanceof HTMLElement && focused.hasAttribute("data-reply-box"))
    return false;
  return boxes.at(-1) === id;
}

export function useDictation({
  enabled,
  onStart,
  onWords,
  field,
}: {
  /** False while the box is disabled: no mic, and any dictation stops. */
  enabled: boolean;
  /** Dictation is about to listen: the box notes where its cursor is. */
  onStart: () => void;
  /**
   * The words heard so far, each time they change (`live`), then the final
   * words with whether Enter asked to send them. Each call replaces the last.
   */
  onWords: (words: string, send: boolean, live: boolean) => void;
  /** The box's words, whose focus decides whose keys they are. */
  field: RefObject<HTMLElement | null>;
}): Dictation {
  const [status, setStatus] = useState<DictationStatus | null>(null);
  const [state, dispatch] = useReducer(dictationReducer, DICTATION_IDLE);
  // The language last picked (by hand or by switching keyboards), kept for next time.
  const [picked, setPicked] = useState<string | null>(
    () => readChatPrefs().dictationLanguage,
  );
  const languages = offeredLanguages(status);
  const language = chooseLanguage(
    languages,
    picked,
    status?.available ? status.keyboard : null,
  );
  const latest = useRef({ state, onStart, onWords, language, languages });
  latest.current = { state, onStart, onWords, language, languages };
  // False once a start is cancelled, so a late answer stops the helper again.
  const wanted = useRef(false);

  const bridge = dictationBridge();
  const wired = Boolean(
    bridge?.dictationStatus &&
    bridge.startDictation &&
    bridge.stopDictation &&
    bridge.cancelDictation &&
    bridge.onDictationEvent,
  );
  const available = enabled && wired && status?.available === true;

  // Asked once: starting the helper asks for no permission.
  useEffect(() => {
    const ask = dictationBridge()?.dictationStatus;
    if (!ask) return;
    let live = true;
    ask()
      .then((answer) => {
        if (live) setStatus(answer);
      })
      .catch(() => {
        // An app from before dictation: no mic.
        if (live)
          setStatus({ available: false, why: "Restart Harbor to dictate." });
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const listen = dictationBridge()?.onDictationEvent;
    if (!listen) return;
    return listen((event) => {
      if (event.kind === "keyboard") {
        // Typing in another language now: dictate in it too, when it is offered.
        const match = findLanguage(latest.current.languages, event.language);
        if (match) pickLanguage(match.locale);
        return;
      }
      const now = latest.current.state;
      const ours =
        dictating(now) &&
        (now.session === null || now.session === event.session);
      if (event.kind === "final" && ours) {
        latest.current.onWords(event.text, now.sendAfter, false);
      } else if (event.kind === "partial" && ours) {
        latest.current.onWords(event.text, false, true);
      }
      dispatch({ type: "event", event });
    });
  }, []);

  function pickLanguage(locale: string): void {
    setPicked(locale);
    writeChatPrefs({ dictationLanguage: locale });
  }

  const switchLanguage = (): void => {
    if (latest.current.state.phase !== "idle") return;
    const next = otherLanguage(
      latest.current.languages,
      latest.current.language,
    );
    if (next) pickLanguage(next.locale);
  };

  const cancel = (): void => {
    wanted.current = false;
    if (latest.current.state.phase === "idle") return;
    dispatch({ type: "cancel" });
    void dictationBridge()
      ?.cancelDictation?.()
      .catch(() => undefined);
  };

  const begin = (): void => {
    const start = dictationBridge()?.startDictation;
    if (!start) return;
    latest.current.onStart();
    wanted.current = true;
    dispatch({ type: "start" });
    start(latest.current.language?.locale)
      .then((reply) => {
        if (!reply.ok) {
          dispatch({ type: "failed", error: reply.error });
          return;
        }
        if (!wanted.current) {
          void dictationBridge()
            ?.cancelDictation?.()
            .catch(() => undefined);
          return;
        }
        dispatch({ type: "started", session: reply.session });
      })
      .catch((err: unknown) => {
        dispatch({
          type: "failed",
          error:
            err instanceof Error ? err.message : "Dictation did not start.",
        });
      });
  };

  const start = (): void => {
    const phase = latest.current.state.phase;
    if (phase !== "idle" && phase !== "consent") return;
    if (!readDictationConsent(latest.current.language?.onDevice ?? true)) {
      dispatch({ type: "ask-consent" });
      return;
    }
    begin();
  };

  const stop = (send = false): void => {
    const phase = latest.current.state.phase;
    if (phase === "starting" || phase === "consent") {
      cancel();
      return;
    }
    if (phase !== "listening") return;
    dispatch({ type: "stop", send });
    void dictationBridge()
      ?.stopDictation?.()
      .catch(() => undefined);
  };

  const toggle = (): void => {
    if (latest.current.state.phase === "listening") stop();
    else if (latest.current.state.phase === "idle") start();
    else if (latest.current.state.phase === "consent") cancel();
  };

  const consent = (yes: boolean): void => {
    if (!yes) {
      dispatch({ type: "cancel" });
      return;
    }
    saveDictationConsent(latest.current.language?.onDevice ?? true);
    begin();
  };

  const actions = useRef({ start, stop, cancel, switchLanguage });
  actions.current = { start, stop, cancel, switchLanguage };

  // A disabled box, or one going away, never leaves the microphone on.
  useEffect(() => {
    if (!enabled) actions.current.cancel();
  }, [enabled]);
  useEffect(() => () => actions.current.cancel(), []);

  // An error says why for a few seconds, then goes.
  useEffect(() => {
    if (!state.error) return;
    const timer = window.setTimeout(
      () => dispatch({ type: "clear-error" }),
      ERROR_SHOWN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [state.error]);

  // The keys, from anywhere on the page this box owns.
  useEffect(() => {
    if (!available) return;
    const id = Symbol("dictation");
    boxes.push(id);
    let held: { at: number; code: string } | null = null;
    const down = (event: KeyboardEvent): void => {
      const phase = latest.current.state.phase;
      if (event.isComposing) return;
      if (!ownsKeys(id, field.current, phase !== "idle")) return;
      // Esc stops and keeps what was said: dropping a minute of talk on a
      // reflex key lost it all. The words can be deleted like any others.
      if (event.key === "Escape" && phase !== "idle") {
        event.preventDefault();
        event.stopPropagation();
        held = null;
        actions.current.stop();
        return;
      }
      // The language key works in the box only, and not while listening.
      if (isLanguageKey(event)) {
        if (field.current === null || document.activeElement !== field.current)
          return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) actions.current.switchLanguage();
        return;
      }
      if (!isDictationKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (phase === "listening") {
        held = null;
        actions.current.stop();
        return;
      }
      if (phase !== "idle") return;
      held = { at: performance.now(), code: event.code };
      actions.current.start();
    };
    const up = (event: KeyboardEvent): void => {
      const press = held;
      if (!press) return;
      if (!releasesHold(event, press.code)) return;
      held = null;
      const phase = latest.current.state.phase;
      if (phase !== "starting" && phase !== "listening") return;
      if (finishesOnRelease(performance.now() - press.at))
        actions.current.stop();
    };
    const blur = (): void => {
      held = null;
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    return () => {
      boxes.splice(boxes.indexOf(id), 1);
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", blur);
    };
  }, [available, field]);

  return {
    available,
    status,
    state,
    active: dictating(state),
    toggle,
    stop,
    cancel,
    consent,
    language,
    languages,
    setLanguage: (locale) => {
      const match = findLanguage(latest.current.languages, locale);
      if (match && latest.current.state.phase === "idle")
        pickLanguage(match.locale);
    },
    switchLanguage,
  };
}
