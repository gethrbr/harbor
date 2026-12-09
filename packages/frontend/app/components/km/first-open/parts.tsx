/**
 * The pieces every First look step is made of: the status mark, a row, a
 * card, a line to copy, a count that climbs, and the step's buttons.
 */
import { useEffect, useRef, useState } from "react";

import {
  AnimatePresence,
  animate,
  motion,
  useReducedMotion,
} from "framer-motion";
import { Loader2 } from "lucide-react";

import { cn } from "@/lib/utils";

import { COUNT_EASE, FADE, HEIGHT, POP, riseVariants } from "./motion";

/** A button's press: scale on the press itself, background on hover, nothing else. */
export const PRESS =
  "transition-[background-color,transform] duration-100 ease-out active:scale-[0.98] motion-reduce:active:scale-100";

export const CARD =
  "overflow-hidden rounded-[10px] border-[0.5px] border-[hsl(var(--edge))] bg-card";

/** `none`: done, and nothing was there (a grey dash, not a success). */
export type MarkState = "wait" | "run" | "ok" | "warn" | "info" | "none";

/** A green tick that draws itself in about 220 ms with a tiny overshoot. */
function Tick({ reduced }: { reduced: boolean }): React.ReactElement {
  return (
    <motion.svg
      viewBox="0 0 16 16"
      className="size-4 text-status-success"
      initial={reduced ? { opacity: 0 } : { scale: 0.6, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={reduced ? FADE : POP}
      aria-hidden
    >
      <circle cx="8" cy="8" r="7" fill="currentColor" opacity="0.16" />
      <motion.path
        d="M4.8 8.2l2.1 2.1 4.3-4.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={{ pathLength: reduced ? 1 : 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }}
      />
    </motion.svg>
  );
}

/** Amber "needs you": it settles with no bounce. */
function Attention(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" className="size-4 text-status-warning" aria-hidden>
      <circle cx="8" cy="8" r="7" fill="currentColor" opacity="0.16" />
      <path
        d="M8 4.6v4.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <circle cx="8" cy="11.2" r="0.95" fill="currentColor" />
    </svg>
  );
}

function Info(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" className="size-4 text-text-tertiary" aria-hidden>
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    </svg>
  );
}

function Waiting(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" className="size-4" aria-hidden>
      <circle
        cx="8"
        cy="8"
        r="6.5"
        fill="none"
        stroke="hsl(var(--edge))"
        strokeDasharray="2 2.6"
      />
    </svg>
  );
}

/**
 * A row's status. The spinner crossfades (120 ms) into what the check found;
 * the spinner is the only thing that turns, and only while a check runs.
 */
export function StatusMark({
  state,
}: {
  state: MarkState;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    <span className="grid size-4 place-items-center" data-state={state}>
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={state}
          className="col-start-1 row-start-1 grid place-items-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduced ? 0.16 : 0.12 }}
        >
          {state === "run" ? (
            <Loader2
              aria-hidden
              className="size-3.5 animate-spin text-text-tertiary"
            />
          ) : state === "ok" ? (
            <Tick reduced={reduced} />
          ) : state === "warn" ? (
            <Attention />
          ) : state === "info" ? (
            <Info />
          ) : state === "none" ? (
            <span
              aria-hidden
              className="h-[1.5px] w-2 rounded-full bg-text-tertiary"
            />
          ) : (
            <Waiting />
          )}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

/** A block of a step: it rises with the step's stagger. */
export function Rise({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div variants={riseVariants(reduced)} className={className}>
      {children}
    </motion.div>
  );
}

/** Content that opens under a row: its height grows on a spring, so nothing jumps. */
export function Grow({
  show,
  children,
}: {
  show: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={reduced ? { opacity: 1 } : { height: "auto", opacity: 1 }}
          exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={reduced ? FADE : HEIGHT}
          className="overflow-hidden"
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** A line to run in Terminal, with Copy. */
export function Command({ line }: { line: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <span className="inline-flex h-[26px] min-w-0 items-center gap-2 rounded-[7px] border-[0.5px] border-input bg-[hsl(var(--background))] pl-2.5 pr-1 font-mono text-xs text-text-primary">
      <span className="truncate">{line}</span>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(line)
            .then(() => setCopied(true))
            .catch(() => undefined);
        }}
        className="h-5 flex-none rounded-[5px] px-1.5 font-sans text-[11px] text-text-tertiary transition-colors hover:bg-white/[0.08] hover:text-text-primary"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

/**
 * A number that climbs from 0 to `to`, easing out over `duration` seconds,
 * in tabular figures. Under reduced motion it is there at once.
 */
export function CountUp({
  to,
  duration,
  onDone,
  render,
}: {
  to: number;
  duration: number;
  onDone?: () => void;
  /** How a value reads, for a unit after it ("1,240 chats"). */
  render?: (value: number) => React.ReactNode;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const [value, setValue] = useState(reduced ? to : 0);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (reduced) {
      setValue(to);
      done.current?.();
      return;
    }
    const controls = animate(0, to, {
      duration,
      ease: COUNT_EASE,
      onUpdate: (v) => setValue(Math.round(v)),
      onComplete: () => done.current?.(),
    });
    return () => controls.stop();
  }, [to, duration, reduced]);
  return (
    <span className="tabular-nums">
      {render ? render(value) : value.toLocaleString("en-US")}
    </span>
  );
}

/** A card's group heading: "Harbor", "Your agents". */
export function Group({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="border-t-[0.5px] border-border bg-background/60 px-3.5 pb-1 pt-[7px] text-[11.5px] font-medium text-text-tertiary first:border-t-0">
      {children}
    </div>
  );
}

/** One row: its mark, its words, and what sits at its end. */
export function Row({
  mark,
  title,
  sub,
  end,
  muted = false,
  warn = false,
  children,
  className,
  ...rest
}: {
  mark: React.ReactNode;
  title: React.ReactNode;
  sub?: React.ReactNode;
  end?: React.ReactNode;
  /** Waiting, or off: its words go quiet. */
  muted?: boolean;
  warn?: boolean;
  children?: React.ReactNode;
  className?: string;
} & Omit<React.HTMLAttributes<HTMLLIElement>, "title">): React.ReactElement {
  return (
    <li
      className={cn(
        "grid min-h-[46px] grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 border-t-[0.5px] border-border px-3.5 py-2 first:border-t-0",
        className,
      )}
      {...rest}
    >
      {mark}
      <span className="min-w-0">
        <span
          className={cn(
            "flex items-center gap-[7px] text-[13px] font-medium",
            muted ? "text-[hsl(var(--text-disabled))]" : "text-text-primary",
          )}
        >
          {title}
        </span>
        {sub && (
          <span
            className={cn(
              "mt-0.5 block text-xs",
              muted
                ? "text-[hsl(var(--text-disabled))]"
                : warn
                  ? "text-text-secondary"
                  : "text-text-tertiary",
            )}
          >
            {sub}
          </span>
        )}
      </span>
      <span className="flex items-center gap-2 text-xs tabular-nums text-text-tertiary">
        {end}
      </span>
      {children && <div className="col-start-2 col-end-4">{children}</div>}
    </li>
  );
}
