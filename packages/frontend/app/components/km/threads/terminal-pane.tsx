/**
 * One terminal in the drawer: xterm.js drawing the chat's shell, which runs in
 * the desktop app. Loaded only when a drawer first opens (`terminal-drawer.tsx`
 * lazy-loads this file), so xterm stays out of the page's first load.
 *
 * Mounting asks the app for the chat's shell in this pane: the running one,
 * with its recent output, or a new login shell in the chat's folder. Unmounting
 * (another chat, drawer hidden) leaves the shell running; it ends when the
 * person ends it, or when Harbor quits.
 */
import { useEffect, useRef, useState } from "react";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import {
  isTerminalKey,
  pageMonoFont,
  pageTerminalTheme,
  rememberSession,
  takeTypedCommand,
  type TerminalSession,
  terminalBridge,
} from "./terminal-model";

export interface TerminalPaneProps {
  threadId: string;
  pane: number;
  cwd: string;
  /** Put the cursor in it once it is drawn. */
  focusOnMount: boolean;
  /** The shell's program, once known: `zsh`. */
  onShell?: (shell: string) => void;
}

/** The dim line written when the shell ends. */
export function endedLine(exitCode: number): string {
  const how = exitCode === 0 ? "" : ` with code ${exitCode}`;
  return `\r\n\u001b[2mThe shell ended${how}. Press Enter for a new one.\u001b[0m\r\n`;
}

export default function TerminalPane({
  threadId,
  pane,
  cwd,
  focusOnMount,
  onShell,
}: TerminalPaneProps): React.ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  // A new shell is asked for after the last one ended: bumping this reopens.
  const [generation, setGeneration] = useState(0);
  const latest = useRef({ focusOnMount, onShell });
  latest.current = { focusOnMount, onShell };

  useEffect(() => {
    const host = hostRef.current;
    const bridge = terminalBridge();
    if (!host || !bridge?.openTerminal) return;
    let disposed = false;
    let session: TerminalSession | null = null;
    let ended = false;

    const term = new Terminal({
      fontFamily: pageMonoFont(),
      fontSize: 12,
      lineHeight: 1.3,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 1,
      scrollback: 5_000,
      theme: pageTerminalTheme(),
      allowProposedApi: false,
      drawBoldTextInBrightColors: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    // Ctrl+` is the drawer's own key: the page toggles it, the shell never sees it.
    term.attachCustomKeyEventHandler((event) => !isTerminalKey(event));
    // The terminal can hold the page's focus without knowing it (focus given
    // while the window was in the back): a hollow cursor, and typing does
    // nothing (founder, 12-12). A click hands it focus anew, so it wakes.
    const wake = (): void => {
      const input = term.textarea;
      if (
        input &&
        document.activeElement === input &&
        !host.querySelector(".xterm.focus")
      ) {
        input.blur();
      }
      requestAnimationFrame(() => term.focus());
    };
    host.addEventListener("pointerdown", wake);
    const fitNow = (): void => {
      if (disposed || host.clientWidth === 0 || host.clientHeight === 0) return;
      try {
        fit.fit();
      } catch {
        // Not laid out yet: the next resize fits it.
      }
    };
    fitNow();
    // The mono face may still be loading: measure again once it is in.
    void document.fonts?.ready.then(() => {
      if (disposed) return;
      term.options.fontFamily = pageMonoFont();
      fitNow();
    });

    let frame = 0;
    const resized = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitNow);
    });
    resized.observe(host);
    // Light and dark follow the page's class.
    const themed = new MutationObserver(() => {
      term.options.theme = pageTerminalTheme();
    });
    themed.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    // Events from before the reply are in its replay, so they are dropped.
    const unlisten = bridge.onTerminalEvent?.((event) => {
      if (!session || event.id !== session.id) return;
      if (event.kind === "data") {
        term.write(event.data);
        return;
      }
      ended = true;
      term.write(endedLine(event.exitCode));
    });
    const typed = term.onData((data) => {
      if (!session) return;
      if (ended) {
        if (data === "\r") setGeneration((was) => was + 1);
        return;
      }
      bridge.writeTerminal?.(session.id, data);
    });
    const sized = term.onResize(({ cols, rows }) => {
      if (session && !ended) bridge.resizeTerminal?.(session.id, cols, rows);
    });

    void bridge
      .openTerminal({
        threadId,
        pane,
        cwd,
        cols: term.cols,
        rows: term.rows,
        fresh: generation > 0,
      })
      .then(
        (reply) => {
          if (disposed) return;
          if (!reply.ok) {
            setError(reply.error);
            return;
          }
          setError(null);
          session = reply.session;
          rememberSession(threadId, pane, reply.session.id);
          // A sign-in asked for from the chat goes in once the shell is there.
          const typedCommand =
            reply.session.exitCode === null
              ? takeTypedCommand(threadId, pane)
              : null;
          if (typedCommand) {
            bridge.writeTerminal?.(reply.session.id, `${typedCommand}\r`);
          }
          latest.current.onShell?.(reply.session.shell);
          if (generation > 0) term.reset();
          if (reply.session.replay !== "") term.write(reply.session.replay);
          if (reply.session.exitCode !== null) {
            ended = true;
            term.write(endedLine(reply.session.exitCode));
          }
          if (latest.current.focusOnMount || generation > 0) term.focus();
        },
        (err: unknown) => {
          if (!disposed) {
            setError(err instanceof Error ? err.message : String(err));
          }
        },
      );

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resized.disconnect();
      host.removeEventListener("pointerdown", wake);
      themed.disconnect();
      unlisten?.();
      typed.dispose();
      sized.dispose();
      term.dispose();
    };
  }, [threadId, pane, cwd, generation]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={hostRef}
        data-terminal-pane={pane}
        className="min-h-0 min-w-0 flex-1 px-3 pt-1.5 [&_.xterm-viewport]:quiet-scrollbar"
      />
      {error && (
        <p
          role="alert"
          className="absolute inset-x-3 top-2 text-xs leading-5 text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}
