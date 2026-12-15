/**
 * The terminal drawer's state and pure helpers: which chats have it open (and
 * split), its height, the Ctrl+` key, and the terminal's colours read off the
 * app's own theme tokens. The shells themselves live in the desktop app
 * (`packages/desktop/src/terminals.ts`), one per chat and pane, kept while the
 * app runs.
 */
import { useSyncExternalStore } from "react";

export interface TerminalSession {
  readonly id: string;
  readonly threadId: string;
  readonly pane: number;
  readonly cwd: string;
  readonly shell: string;
  readonly replay: string;
  readonly exitCode: number | null;
}

export type TerminalOpenReply =
  | { ok: true; session: TerminalSession }
  | { ok: false; error: string };

export type TerminalEvent =
  | { kind: "data"; id: string; data: string }
  | { kind: "exit"; id: string; exitCode: number; signal: number | null };

/** The part of `window.harbor` the drawer uses; absent in a browser and in an app from before it. */
export interface TerminalBridge {
  openTerminal?: (request: {
    threadId: string;
    pane: number;
    cwd: string;
    cols: number;
    rows: number;
    fresh?: boolean;
  }) => Promise<TerminalOpenReply>;
  writeTerminal?: (id: string, data: string) => void;
  resizeTerminal?: (id: string, cols: number, rows: number) => void;
  closeTerminal?: (id: string) => Promise<{ ok: boolean }>;
  onTerminalEvent?: (listener: (event: TerminalEvent) => void) => () => void;
}

export function terminalBridge(): TerminalBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as TerminalBridge | undefined) ?? null;
}

/** True when this window can open a shell: the desktop app, new enough. */
export function canOpenTerminal(): boolean {
  return Boolean(terminalBridge()?.openTerminal);
}

// ---------------------------------------------------------------- the store

interface DrawerState {
  /** Chats whose drawer is open. */
  readonly open: ReadonlySet<string>;
  /** Chats whose drawer shows two terminals side by side. */
  readonly split: ReadonlySet<string>;
}

let state: DrawerState = { open: new Set(), split: new Set() };
const listeners = new Set<() => void>();

function set(next: DrawerState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const toggled = (
  all: ReadonlySet<string>,
  id: string,
  on: boolean,
): Set<string> => {
  const next = new Set(all);
  if (on) next.add(id);
  else next.delete(id);
  return next;
};

/** Open or close a chat's drawer. Its shells keep running either way. */
export function setTerminalOpen(threadId: string, open: boolean): void {
  if (state.open.has(threadId) === open) return;
  set({ ...state, open: toggled(state.open, threadId, open) });
}

/** The chat whose drawer should take the cursor when it next draws, or null. */
let focusRequest: string | null = null;

/**
 * Open a chat's drawer with the cursor in its shell (Ctrl+`, the palette's
 * "Open terminal"). Already open: the shell takes the cursor again.
 */
export function openTerminalFocused(threadId: string): void {
  focusRequest = threadId;
  if (state.open.has(threadId)) {
    document
      .querySelector<HTMLElement>(
        `[data-terminal-thread="${CSS.escape(threadId)}"] .xterm-helper-textarea`,
      )
      ?.focus();
    focusRequest = null;
    return;
  }
  setTerminalOpen(threadId, true);
}

/**
 * Whether this chat's drawer was opened to take the cursor, without using
 * the ask up: a state initializer must be pure, as React runs it twice in
 * development and keeps the second answer (the drawer then opened by
 * Ctrl+` left the cursor in the box). The drawer takes it in an effect.
 */
export function wantsFocus(threadId: string): boolean {
  return focusRequest === threadId;
}

/** Whether this chat's drawer was opened to take the cursor; asks once. */
export function takeFocusRequest(threadId: string): boolean {
  if (focusRequest !== threadId) return false;
  focusRequest = null;
  return true;
}

export function toggleTerminal(threadId: string): void {
  setTerminalOpen(threadId, !state.open.has(threadId));
}

export function setTerminalSplit(threadId: string, split: boolean): void {
  if (state.split.has(threadId) === split) return;
  set({ ...state, split: toggled(state.split, threadId, split) });
}

export function isTerminalOpen(threadId: string): boolean {
  return state.open.has(threadId);
}

/** Whether the chat's drawer is open and split, re-rendering on change. */
export function useTerminalState(threadId: string): {
  open: boolean;
  split: boolean;
} {
  const now = useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
  return { open: now.open.has(threadId), split: now.split.has(threadId) };
}

/** For tests: forget every drawer. */
export function resetTerminalState(): void {
  sessions.clear();
  typedOnOpen.clear();
  set({ open: new Set(), split: new Set() });
}

// ---------------------------------------------------------------- shells

/** The shell each chat's pane shows, by `threadId` and pane, as the app named it. */
const sessions = new Map<string, string>();
const paneKey = (threadId: string, pane: number): string =>
  `${threadId}\u0000${pane}`;

export function rememberSession(
  threadId: string,
  pane: number,
  id: string,
): void {
  sessions.set(paneKey(threadId, pane), id);
}

/** A command waiting for a chat's first shell, typed in once it opens. */
const typedOnOpen = new Map<string, string>();

/**
 * Open a chat's drawer and type `command` into its first shell, with Enter
 * (an account's sign-in). A shell already shown gets it at once; else the
 * shell takes it when it opens (`takeTypedCommand`).
 */
export function runInTerminal(threadId: string, command: string): void {
  const id = sessions.get(paneKey(threadId, 0));
  const write = terminalBridge()?.writeTerminal;
  if (id && write && state.open.has(threadId)) {
    write(id, `${command}\r`);
    openTerminalFocused(threadId);
    return;
  }
  typedOnOpen.set(threadId, command);
  openTerminalFocused(threadId);
}

/** The command waiting for this chat's first shell, taken once; null for none. */
export function takeTypedCommand(
  threadId: string,
  pane: number,
): string | null {
  if (pane !== 0) return null;
  const command = typedOnOpen.get(threadId) ?? null;
  typedOnOpen.delete(threadId);
  return command;
}

/**
 * End the shell in one pane, when the page has shown it. One never shown is
 * left alone: asking the app for it would start one.
 */
export async function closePane(threadId: string, pane: number): Promise<void> {
  const key = paneKey(threadId, pane);
  const id = sessions.get(key);
  if (!id) return;
  sessions.delete(key);
  await terminalBridge()?.closeTerminal?.(id);
}

// ---------------------------------------------------------------- height

const HEIGHT_KEY = "harbor.threads.terminal-height";
export const TERMINAL_HEIGHT = 260;
export const TERMINAL_MIN = 120;
/** The drawer never takes more than this share of the chat's height. */
export const TERMINAL_MAX_SHARE = 0.75;

export function clampHeight(height: number, available: number): number {
  const max = Math.max(
    TERMINAL_MIN,
    Math.floor(available * TERMINAL_MAX_SHARE),
  );
  return Math.round(Math.min(max, Math.max(TERMINAL_MIN, height)));
}

export function readHeight(): number {
  try {
    const value = Number(window.localStorage.getItem(HEIGHT_KEY));
    return Number.isFinite(value) && value > 0 ? value : TERMINAL_HEIGHT;
  } catch {
    return TERMINAL_HEIGHT;
  }
}

export function writeHeight(height: number | null): void {
  try {
    if (height === null) window.localStorage.removeItem(HEIGHT_KEY);
    else window.localStorage.setItem(HEIGHT_KEY, String(Math.round(height)));
  } catch {
    // Not kept: the drawer keeps the height for this visit.
  }
}

// ---------------------------------------------------------------- keys

export interface KeyPress {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Ctrl+` (the key left of 1, whatever the layout prints on it) toggles the drawer. */
export function isTerminalKey(press: KeyPress): boolean {
  return (
    press.ctrlKey &&
    !press.metaKey &&
    !press.altKey &&
    !press.shiftKey &&
    (press.code === "Backquote" || press.key === "`")
  );
}

// ---------------------------------------------------------------- theme

/** "240 3.2% 6.1%" (a token's value) as #rrggbb; null when it is not one. */
export function hslTokenToHex(token: string): string | null {
  const match = /^\s*(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%/.exec(
    token,
  );
  if (!match) return null;
  const hue = (((Number(match[1]) % 360) + 360) % 360) / 360;
  const sat = Number(match[2]) / 100;
  const light = Number(match[3]) / 100;
  const channel = (shift: number): number => {
    const t = (hue + shift + 1) % 1;
    const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
    const p = 2 * light - q;
    const value =
      t < 1 / 6
        ? p + (q - p) * 6 * t
        : t < 1 / 2
          ? q
          : t < 2 / 3
            ? p + (q - p) * (2 / 3 - t) * 6
            : p;
    return Math.round(value * 255);
  };
  return `#${[channel(1 / 3), channel(0), channel(-1 / 3)]
    .map((part) => part.toString(16).padStart(2, "0"))
    .join("")}`;
}

/** The terminal's colours: xterm's ITheme, as far as the drawer sets it. */
export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

type Ansi = Omit<
  TerminalTheme,
  | "background"
  | "foreground"
  | "cursor"
  | "cursorAccent"
  | "selectionBackground"
>;

/**
 * The 16 program colours, quiet enough for Harbor's grey surfaces: each clears
 * 4.5:1 on the page in its theme, except the two blacks and whites, which a
 * program uses for faint text.
 */
const ANSI_LIGHT: Ansi = {
  black: "#1c2326",
  red: "#b42318",
  green: "#207e42",
  yellow: "#8a5a00",
  blue: "#2459b3",
  magenta: "#8e3fa8",
  cyan: "#137a6b",
  white: "#6b7477",
  brightBlack: "#5f6d70",
  brightRed: "#c4321f",
  brightGreen: "#1f7a40",
  brightYellow: "#94640a",
  brightBlue: "#2f64c0",
  brightMagenta: "#9b4bb5",
  brightCyan: "#147c6c",
  brightWhite: "#101c20",
};

const ANSI_DARK: Ansi = {
  black: "#3a3b3e",
  red: "#f0675d",
  green: "#6fcf8f",
  yellow: "#e2b85c",
  blue: "#7aa7f0",
  magenta: "#c895e6",
  cyan: "#6fd0c2",
  white: "#c9cacd",
  brightBlack: "#7d7f84",
  brightRed: "#f58a82",
  brightGreen: "#8ddca7",
  brightYellow: "#ecc878",
  brightBlue: "#98bbf4",
  brightMagenta: "#d6aeee",
  brightCyan: "#8fdcd1",
  brightWhite: "#f2f3f4",
};

/**
 * The theme from the page's tokens (`--background`, `--foreground`), so the
 * terminal follows light and dark with the rest of Harbor. `read` returns a
 * token's raw value; `dark` is whether the page is in its dark theme.
 */
export function terminalTheme(
  read: (token: string) => string,
  dark: boolean,
): TerminalTheme {
  const background =
    hslTokenToHex(read("--background")) ?? (dark ? "#0f0f10" : "#f8fbfb");
  const foreground =
    hslTokenToHex(read("--foreground")) ?? (dark ? "#dfe0e2" : "#101c20");
  // The colours that mean the same thing in the app come from its tokens;
  // the palette covers the ones it has no token for (blue, cyan).
  const fromTokens: Partial<Ansi> = {};
  for (const [names, token] of ANSI_TOKENS) {
    const hex = hslTokenToHex(read(token));
    if (!hex) continue;
    for (const name of names) fromTokens[name] = hex;
  }
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    // The foreground at a fifth, as a selection wash.
    selectionBackground: `${foreground}33`,
    ...(dark ? ANSI_DARK : ANSI_LIGHT),
    ...fromTokens,
  };
}

/** Which program colours follow which app token. */
const ANSI_TOKENS: ReadonlyArray<readonly [ReadonlyArray<keyof Ansi>, string]> =
  [
    [["red", "brightRed"], "--status-danger"],
    [["green", "brightGreen"], "--status-success"],
    [["yellow", "brightYellow"], "--status-warning"],
    [["magenta", "brightMagenta"], "--chart-5"],
    [["brightBlack"], "--muted-foreground"],
    [["white"], "--text-secondary"],
    [["brightWhite"], "--foreground"],
  ];

/** The theme as the page shows it now. */
export function pageTerminalTheme(): TerminalTheme {
  const root = document.documentElement;
  const style = window.getComputedStyle(root);
  return terminalTheme(
    (token) => style.getPropertyValue(token),
    root.classList.contains("dark"),
  );
}

/** The app's mono face, as Tailwind's `font-mono` resolves it. */
export function pageMonoFont(): string {
  const probe = document.createElement("span");
  probe.className = "font-mono";
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  document.body.appendChild(probe);
  const family = window.getComputedStyle(probe).fontFamily;
  probe.remove();
  return family && family !== ""
    ? family
    : '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace';
}

/** The folder's last part, for the drawer's label. */
export function folderName(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter((part) => part !== "");
  return parts.at(-1) ?? cwd;
}
