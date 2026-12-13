/**
 * The terminal drawer under a chat: a real shell in the chat's folder, opened
 * with Ctrl+` or the header's terminal button. It can be dragged taller or
 * shorter (the height is kept), split into two shells side by side, and
 * hidden again; its shells keep running per chat while Harbor is open, and end
 * when Harbor quits. Only the desktop app can run a shell, so in a browser
 * neither the drawer nor its button shows.
 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { motion, useReducedMotion } from "framer-motion";
import { ChevronDown, Columns2, SquareTerminal, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { KM_FOCUS } from "../parts";
import {
  canOpenTerminal,
  clampHeight,
  closePane,
  folderName,
  isTerminalKey,
  openTerminalFocused,
  readHeight,
  setTerminalOpen,
  setTerminalSplit,
  takeFocusRequest,
  TERMINAL_HEIGHT,
  toggleTerminal,
  useTerminalState,
  wantsFocus,
  writeHeight,
} from "./terminal-model";
import { focusReplyBox } from "./use-thread-keys";

const TerminalPane = lazy(() => import("./terminal-pane"));

/** How far one arrow key moves the drawer's edge, and Shift+arrow. */
const STEP = 16;
const BIG_STEP = 64;

const ICON_BUTTON = cn(
  "size-6 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
  KM_FOCUS,
);

/** The header's terminal button: shows and hides the chat's drawer. */
export function TerminalButton({
  threadId,
  cwd,
}: {
  threadId: string;
  cwd: string | null | undefined;
}): React.ReactElement | null {
  const { open } = useTerminalState(threadId);
  if (!cwd || !canOpenTerminal()) return null;
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-pressed={open}
      aria-label={open ? "Hide the terminal" : "Open a terminal"}
      title={`${open ? "Hide the terminal" : "Open a terminal in this chat's folder"} (Ctrl+\`)`}
      onClick={() => toggleTerminal(threadId)}
      className={cn(ICON_BUTTON, open && "bg-accent text-text-primary")}
    >
      <SquareTerminal aria-hidden />
    </Button>
  );
}

/**
 * The drawer for the open chat. Mounted for every open chat (it listens for
 * Ctrl+`), and draws nothing while closed.
 */
export function TerminalDrawer({
  threadId,
  cwd,
}: {
  threadId: string;
  cwd: string | null | undefined;
}): React.ReactElement | null {
  const { open, split } = useTerminalState(threadId);
  const usable = Boolean(cwd) && canOpenTerminal();

  useEffect(() => {
    if (!usable) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!isTerminalKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (open) {
        setTerminalOpen(threadId, false);
        focusReplyBox();
      } else {
        // Opened by the key: the cursor goes into the shell.
        openTerminalFocused(threadId);
      }
    };
    // Capture: the key is the drawer's even while the shell has the cursor.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [usable, open, threadId]);

  if (!usable || !open || !cwd) return null;
  return <Drawer threadId={threadId} cwd={cwd} split={split} />;
}

function Drawer({
  threadId,
  cwd,
  split,
}: {
  threadId: string;
  cwd: string;
  split: boolean;
}): React.ReactElement {
  const reduced = useReducedMotion();
  // Opened by Ctrl+` or the palette: the cursor goes into the shell.
  const [focusOnMount] = useState(() => wantsFocus(threadId));
  useEffect(() => {
    takeFocusRequest(threadId);
  }, [threadId]);
  const rootRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(readHeight);
  const [dragging, setDragging] = useState(false);
  const [shell, setShell] = useState<string | null>(null);
  const drag = useRef<{ y: number; height: number } | null>(null);

  /** The room the chat column has, so the drawer never takes all of it. */
  const available = (): number =>
    rootRef.current?.parentElement?.clientHeight || window.innerHeight;
  const shown = clampHeight(height, available());
  const resizeTo = (next: number): void => {
    const clamped = clampHeight(next, available());
    setHeight(clamped);
    writeHeight(clamped);
  };
  const reset = (): void => {
    setHeight(TERMINAL_HEIGHT);
    writeHeight(null);
  };

  const onPointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
  ): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { y: event.clientY, height: shown };
    setDragging(true);
  };
  const onPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
  ): void => {
    const from = drag.current;
    if (!from) return;
    // Dragging the top edge up makes the drawer taller.
    resizeTo(from.height + (from.y - event.clientY));
  };
  const endDrag = (event: React.PointerEvent<HTMLButtonElement>): void => {
    if (!drag.current) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
  };
  const onEdgeKey = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    const step = event.shiftKey ? BIG_STEP : STEP;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      resizeTo(shown + (event.key === "ArrowUp" ? step : -step));
    } else if (event.key === "Enter") {
      event.preventDefault();
      reset();
    }
  };

  const unsplit = (): void => {
    setTerminalSplit(threadId, false);
    // The right-hand shell ends with its pane: a split is opened fresh.
    void closePane(threadId, 1);
  };

  return (
    <motion.section
      ref={rootRef}
      aria-label="Terminal"
      data-terminal-thread={threadId}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        reduced
          ? { duration: 0.12 }
          : { type: "spring", bounce: 0, duration: 0.3 }
      }
      style={{ height: shown }}
      className="relative flex flex-none flex-col border-t border-border bg-background"
    >
      <button
        type="button"
        aria-label={`Resize the terminal, ${shown} pixels tall. Arrow keys resize, Enter resets.`}
        title="Drag to resize. Double-click to reset."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={reset}
        onKeyDown={onEdgeKey}
        className="group/edge absolute inset-x-0 -top-[5px] z-20 h-[9px] cursor-row-resize touch-none bg-transparent p-0 outline-none"
      >
        <span
          aria-hidden
          className={cn(
            "absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-transparent transition-colors duration-press group-hover/edge:bg-text-tertiary/60 group-focus-visible/edge:bg-ring",
            dragging && "bg-text-tertiary/80",
          )}
        />
      </button>
      <header className="flex h-8 flex-none items-center gap-2 pl-4 pr-2">
        <SquareTerminal
          aria-hidden
          className="size-3.5 flex-none text-text-tertiary"
        />
        <span className="text-xs font-medium text-text-secondary">
          Terminal
        </span>
        <span
          title={cwd}
          className="min-w-0 truncate font-mono text-2xs text-text-tertiary"
        >
          {shell ? `${shell} in ${folderName(cwd)}` : folderName(cwd)}
        </span>
        <div className="ml-auto flex flex-none items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon"
            aria-pressed={split}
            aria-label={split ? "Back to one terminal" : "Split the terminal"}
            title={
              split
                ? "Back to one terminal (ends the right one)"
                : "Split: a second shell beside this one"
            }
            onClick={() =>
              split ? unsplit() : setTerminalSplit(threadId, true)
            }
            className={cn(ICON_BUTTON, split && "bg-accent text-text-primary")}
          >
            <Columns2 aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Hide the terminal"
            title="Hide the terminal; it keeps running (Ctrl+`)"
            onClick={() => {
              setTerminalOpen(threadId, false);
              focusReplyBox();
            }}
            className={ICON_BUTTON}
          >
            <ChevronDown aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="End the terminal"
            title="End the shell and close the terminal"
            onClick={() => {
              void closePane(threadId, 0);
              void closePane(threadId, 1);
              setTerminalSplit(threadId, false);
              setTerminalOpen(threadId, false);
              focusReplyBox();
            }}
            className={ICON_BUTTON}
          >
            <X aria-hidden />
          </Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <Suspense fallback={<div className="flex-1" />}>
          <TerminalPane
            key={`${threadId}:0`}
            threadId={threadId}
            pane={0}
            cwd={cwd}
            focusOnMount={focusOnMount}
            onShell={setShell}
          />
          {split && (
            <>
              <div aria-hidden className="w-px flex-none bg-border" />
              <TerminalPane
                key={`${threadId}:1`}
                threadId={threadId}
                pane={1}
                cwd={cwd}
                focusOnMount
              />
            </>
          )}
        </Suspense>
      </div>
    </motion.section>
  );
}
