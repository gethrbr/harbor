import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import type { DictationEvent, DictationStatus } from "./dictation-model";

/** The desktop app's dictation calls, with a hand to send its events. */
function installBridge(
  status: DictationStatus = {
    available: true,
    locale: "en-US",
    language: "English",
    onDevice: true,
  },
) {
  let listener: ((event: DictationEvent) => void) | null = null;
  const bridge = {
    dictationStatus: vi.fn().mockResolvedValue(status),
    startDictation: vi.fn().mockResolvedValue({ ok: true, session: 1 }),
    stopDictation: vi.fn().mockResolvedValue({ ok: true }),
    cancelDictation: vi.fn().mockResolvedValue({ ok: true }),
    onDictationEvent: vi.fn((next: (event: DictationEvent) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    }),
  };
  window.harbor = bridge as unknown as NonNullable<Window["harbor"]>;
  const emit = (event: DictationEvent): void => {
    act(() => listener?.(event));
  };
  return { bridge, emit };
}

function setup(): { onSubmit: ReturnType<typeof vi.fn> } {
  const onSubmit = vi.fn().mockResolvedValue(true);
  render(
    <ReplyBox
      placeholder="Message Claude Code…"
      label="Send to Claude Code"
      hint={null}
      busy={false}
      onSubmit={onSubmit}
    />,
  );
  return { onSubmit };
}

const box = (): HTMLTextAreaElement =>
  screen.getByRole("textbox", { name: "Message Claude Code…" });
const mic = (): HTMLElement => screen.getByRole("button", { name: "Dictate" });

/** Consent given, the mic pressed, and the helper listening. */
async function listen(
  emit: (event: DictationEvent) => void,
  bridge: ReturnType<typeof installBridge>["bridge"],
): Promise<void> {
  window.localStorage.setItem("harbor:dictation-consent:v1", "yes");
  fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
  await waitFor(() => expect(bridge.startDictation).toHaveBeenCalledOnce());
  emit({ kind: "listening", session: 1 });
}

afterEach(() => {
  delete window.harbor;
  window.localStorage.clear();
});

describe("dictation in the reply box", () => {
  it("shows no mic in a browser, nor when the app has no helper", async () => {
    setup();
    expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();

    const { bridge } = installBridge({
      available: false,
      why: "Dictation needs the Harbor app for Mac, built with it.",
    });
    setup();
    await waitFor(() => expect(bridge.dictationStatus).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();
  });

  it("shows no mic when an older app cannot answer", async () => {
    const { bridge } = installBridge();
    bridge.dictationStatus.mockRejectedValue(
      new Error("Restart Harbor to get this. It was added in this update."),
    );
    setup();
    await waitFor(() => expect(bridge.dictationStatus).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();
  });

  it("asks once, then listens: the words go into the box as they are heard, the final words replace them", async () => {
    const { bridge, emit } = installBridge();
    setup();
    fireEvent.change(box(), { target: { value: "Please" } });
    fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
    // The consent line, before macOS asks anything.
    expect(
      screen.getByText(/turned into text on this Mac/),
    ).toBeInTheDocument();
    expect(bridge.startDictation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(bridge.startDictation).toHaveBeenCalledOnce());
    expect(window.localStorage.getItem("harbor:dictation-consent:v1")).toBe(
      "yes",
    );

    emit({ kind: "listening", session: 1 });
    emit({ kind: "level", session: 1, level: 0.6 });
    emit({ kind: "partial", session: 1, text: "fix the" });
    expect(box()).toHaveValue("Please fix the");
    emit({ kind: "partial", session: 1, text: "fix the bug" });
    expect(box()).toHaveValue("Please fix the bug");
    expect(box()).not.toHaveAttribute("readonly");
    // While it listens the mic shows the time, and is the way to stop.
    expect(
      screen.getByRole("button", { name: "Stop dictating" }),
    ).toHaveTextContent("0:00");

    fireEvent.click(screen.getByRole("button", { name: "Stop dictating" }));
    expect(bridge.stopDictation).toHaveBeenCalledOnce();
    emit({ kind: "final", session: 1, text: "fix the tests" });
    emit({ kind: "end", session: 1 });
    expect(box()).toHaveValue("Please fix the tests");
    expect(mic()).toHaveAttribute("aria-pressed", "false");
  });

  it("sending while it listens stops it, and nothing it heard comes back into the box", async () => {
    const { bridge, emit } = installBridge();
    const { onSubmit } = setup();
    await listen(emit, bridge);
    emit({ kind: "partial", session: 1, text: "send this" });
    fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(bridge.cancelDictation).toHaveBeenCalledOnce();
    emit({ kind: "partial", session: 1, text: "send this and more" });
    emit({ kind: "final", session: 1, text: "send this and more" });
    expect(box()).toHaveValue("");
  });

  it("Esc stops and keeps the words, to edit or send", async () => {
    const { bridge, emit } = installBridge();
    const { onSubmit } = setup();
    await listen(emit, bridge);
    emit({ kind: "partial", session: 1, text: "keep this" });
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(bridge.stopDictation).toHaveBeenCalledOnce();
    expect(bridge.cancelDictation).not.toHaveBeenCalled();
    emit({ kind: "final", session: 1, text: "keep this" });
    emit({ kind: "end", session: 1 });
    expect(box()).toHaveValue("keep this");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("typing while it listens stops it, and words still on their way leave the edit alone", async () => {
    const { bridge, emit } = installBridge();
    setup();
    await listen(emit, bridge);
    emit({ kind: "partial", session: 1, text: "hello world" });
    fireEvent.keyDown(box(), { key: "!" });
    expect(bridge.stopDictation).toHaveBeenCalledOnce();
    fireEvent.change(box(), { target: { value: "hello world!" } });
    emit({ kind: "final", session: 1, text: "hello world" });
    emit({ kind: "end", session: 1 });
    expect(box()).toHaveValue("hello world!");
  });

  it("never sends by itself; Enter while listening finishes and sends", async () => {
    const { bridge, emit } = installBridge();
    const { onSubmit } = setup();
    await listen(emit, bridge);
    emit({ kind: "final", session: 1, text: "ignored without a stop" });
    // Words that arrive without Enter only go in the box.
    expect(onSubmit).not.toHaveBeenCalled();

    bridge.startDictation.mockResolvedValue({ ok: true, session: 2 });
    emit({ kind: "end", session: 1 });
    fireEvent.change(box(), { target: { value: "" } });
    fireEvent.click(mic());
    await waitFor(() => expect(bridge.startDictation).toHaveBeenCalledTimes(2));
    emit({ kind: "listening", session: 2 });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(bridge.stopDictation).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    emit({ kind: "final", session: 2, text: "run the build" });
    emit({ kind: "end", session: 2 });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("run the build"));
  });

  it("Cmd+Shift+D starts and stops it from the keyboard", async () => {
    const { bridge, emit } = installBridge();
    window.localStorage.setItem("harbor:dictation-consent:v1", "yes");
    setup();
    await screen.findByRole("button", { name: "Dictate" });
    box().focus();
    fireEvent.keyDown(box(), {
      key: "d",
      code: "KeyD",
      metaKey: true,
      shiftKey: true,
    });
    fireEvent.keyUp(box(), {
      key: "d",
      code: "KeyD",
      metaKey: true,
      shiftKey: true,
    });
    await waitFor(() => expect(bridge.startDictation).toHaveBeenCalledOnce());
    emit({ kind: "listening", session: 1 });
    fireEvent.keyDown(box(), {
      key: "d",
      code: "KeyD",
      metaKey: true,
      shiftKey: true,
    });
    expect(bridge.stopDictation).toHaveBeenCalledOnce();
  });

  it("says why when macOS said no", async () => {
    const { bridge, emit } = installBridge();
    setup();
    await listen(emit, bridge);
    emit({
      kind: "error",
      session: 1,
      code: "microphone-denied",
      message:
        "Harbor cannot use the microphone. Turn it on in System Settings, Privacy & Security, Microphone.",
    });
    emit({ kind: "end", session: 1 });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /cannot use the microphone/,
    );
  });
});

const LANGUAGES = [
  { locale: "en-US", name: "English", native: "English", onDevice: true },
  { locale: "he-IL", name: "Hebrew", native: "עברית", onDevice: false },
  { locale: "fr-FR", name: "French", native: "français", onDevice: false },
];

function installLanguages(keyboard: string | null) {
  return installBridge({
    available: true,
    locale: "en-US",
    language: "English",
    onDevice: true,
    languages: LANGUAGES,
    keyboard,
  });
}

const chip = (): HTMLElement =>
  screen.getByRole("button", { name: /^Dictation language/ });

describe("the dictation language", () => {
  it("starts in the keyboard's language on first use, with the consent for Apple's service", async () => {
    // Consent for on-device languages was given before; Hebrew still asks once.
    window.localStorage.setItem("harbor:dictation-consent:v1", "yes");
    const { bridge } = installLanguages("he");
    setup();
    await screen.findByRole("button", { name: "Dictate" });
    expect(chip()).toHaveTextContent("עב");
    fireEvent.click(mic());
    expect(
      screen.getByText(
        /Hebrew is turned into text by Apple's speech service, not on this Mac/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(bridge.startDictation).toHaveBeenCalledWith("he-IL"),
    );
  });

  it("switches between the two main languages in one click, and remembers it", async () => {
    window.localStorage.setItem("harbor:dictation-consent:v1", "yes");
    const { bridge } = installLanguages(null);
    setup();
    await screen.findByRole("button", { name: "Dictate" });
    expect(chip()).toHaveTextContent("EN");
    fireEvent.click(chip());
    expect(chip()).toHaveTextContent("עב");
    expect(
      JSON.parse(window.localStorage.getItem("harbor.threads.prefs") ?? "{}"),
    ).toMatchObject({ dictationLanguage: "he-IL" });
    fireEvent.click(chip());
    expect(chip()).toHaveTextContent("EN");
    fireEvent.click(mic());
    await waitFor(() =>
      expect(bridge.startDictation).toHaveBeenCalledWith("en-US"),
    );
  });

  it("Cmd+Shift+L in the box switches, and a keyboard switch is followed", async () => {
    const { emit } = installLanguages(null);
    setup();
    await screen.findByRole("button", { name: "Dictate" });
    box().focus();
    fireEvent.keyDown(box(), {
      key: "l",
      code: "KeyL",
      metaKey: true,
      shiftKey: true,
    });
    expect(chip()).toHaveTextContent("עב");
    emit({ kind: "keyboard", session: 0, language: "fr" });
    expect(chip()).toHaveTextContent("FR");
  });

  it("shows no chip when only one language is offered", async () => {
    installBridge();
    setup();
    await screen.findByRole("button", { name: "Dictate" });
    expect(
      screen.queryByRole("button", { name: /^Dictation language/ }),
    ).toBeNull();
  });
});
