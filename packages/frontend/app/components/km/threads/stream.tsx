/**
 * A live answer as it streams: its words fading in as they arrive with a
 * soft dot where the next ones land, its tools as a compact work log that
 * folds a long run into one line ("Ran 6 commands"), and a pill back to the
 * newest words when the person has scrolled up to read.
 */
import "./stream.css";

import { memo, useEffect, useMemo, useRef, useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowDown, ChevronRight } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { CROSSFADE, MESSAGE, STEP } from "./chat-motion";
import { ChatToolLine } from "./chat-parts";
import { ReplyMarkdown } from "./reply-markdown";
import { FOLD_AT, type ToolStep, toolSummary } from "./stream-model";

/** The few fields of a Markdown tree (hast) the word splitter reads. */
interface TreeNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: TreeNode[];
  properties?: Record<string, unknown>;
}

/** Words inside these stay whole: code is read as a block, not word by word. */
const KEEP_WHOLE = new Set(["pre", "code", "svg"]);
/** Blocks whose words the caret can follow. */
const TEXT_BLOCKS = new Set(["p", "li", "h1", "h2", "h3", "h4", "h5", "h6"]);
/** Blocks the caret looks inside for the last words. */
const CONTAINERS = new Set(["ul", "ol", "blockquote", "li"]);

/**
 * New words land one after another, 40ms apart, as OpenBot's do
 * (2026-12-13), instead of a whole chunk at once. `shown` is how many words
 * were already on screen; the counter runs through this render's words.
 */
interface WordCount {
  shown: number;
  total: number;
}

/** The most steps a chunk staggers over (15 x 40ms), so a big one never lags. */
const MAX_STAGGER = 15;

function wordSpan(word: string, count: WordCount): TreeNode {
  const at = count.total - count.shown;
  count.total += 1;
  return {
    type: "element",
    tagName: "span",
    properties: {
      className: ["stream-word"],
      ...(at > 0 ? { style: `--word-at:${Math.min(at, MAX_STAGGER)}` } : {}),
    },
    children: [{ type: "text", value: word }],
  };
}

/** Every text node's words, each in its own span, so a new word mounts alone. */
function splitWords(node: TreeNode, count: WordCount): void {
  if (!node.children) return;
  const next: TreeNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && child.value) {
      for (const token of child.value.split(/(\s+)/)) {
        if (token === "") continue;
        next.push(
          /^\s+$/.test(token)
            ? { type: "text", value: token }
            : wordSpan(token, count),
        );
      }
      continue;
    }
    if (child.type === "element" && !KEEP_WHOLE.has(child.tagName ?? "")) {
      splitWords(child, count);
    }
    next.push(child);
  }
  node.children = next;
}

/** The block the last words are in, or null when the answer ends in code or a table. */
function caretHost(node: TreeNode): TreeNode | null {
  const elements = (node.children ?? []).filter(
    (child) => child.type === "element",
  );
  const last = elements[elements.length - 1];
  if (!last) return null;
  const tag = last.tagName ?? "";
  if (CONTAINERS.has(tag)) {
    return caretHost(last) ?? (TEXT_BLOCKS.has(tag) ? last : null);
  }
  return TEXT_BLOCKS.has(tag) ? last : null;
}

const CARET: TreeNode = {
  type: "element",
  tagName: "span",
  properties: { className: ["stream-caret"], ariaHidden: "true" },
  children: [],
};

/** A rehype step: words in spans, and the caret after the last of them. */
function rehypeStream(options: { caret: boolean; count: WordCount }) {
  return (tree: TreeNode): void => {
    options.count.total = 0;
    splitWords(tree, options.count);
    if (!options.caret) return;
    const host = caretHost(tree) ?? tree;
    host.children = [...(host.children ?? []), CARET];
  };
}

/**
 * Words still arriving. Each word is its own element, so React keeps the ones
 * already drawn and only a new word mounts, fading up as it lands. The caret
 * sits after the last word while more are coming.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  text,
  caret,
  className,
}: {
  text: string;
  caret: boolean;
  className?: string;
}): React.ReactElement {
  // Read by the rehype step on every render; settled once the words are drawn.
  const count = useRef<WordCount>({ shown: 0, total: 0 }).current;
  useEffect(() => {
    count.shown = count.total;
  });
  const plugins = useMemo(
    () => [[rehypeStream, { caret, count }] as const],
    [caret, count],
  );
  return (
    <ReplyMarkdown
      text={text}
      className={className}
      // The tuple form of a unified plugin, typed loosely by react-markdown.
      rehypePlugins={
        plugins as unknown as React.ComponentProps<
          typeof ReplyMarkdown
        >["rehypePlugins"]
      }
    />
  );
});

/** A fold of steps opening or closing: OpenBot's 240ms ease-out. */
const FOLD = { duration: 0.24, ease: [0.23, 1, 0.32, 1] } as const;

/**
 * A run of tools in one answer: each one a line on a quiet rail, ticked once
 * it is done. The tool running now is not drawn here: the agent's working
 * line under the answer says it ("Running npm test"), and it settles onto
 * the rail when the next thing comes. A run of four or more folds under one
 * line ("Ran 6 commands") that opens on a click.
 */
export function ToolGroup({
  steps,
  running = null,
}: {
  /** Every tool in the run, the running one too. */
  steps: readonly ToolStep[];
  /** The newest tool, while the agent is still in it: counted, not drawn. */
  running?: ToolStep | null;
}): React.ReactElement | null {
  const reduced = useReducedMotion() ?? false;
  const [open, setOpen] = useState(false);
  const done = running ? steps.filter((step) => step !== running) : steps;
  const folds = steps.length >= FOLD_AT;
  const shown = !folds || open ? done : [];
  if (!folds && shown.length === 0) return null;

  return (
    <div className="flex flex-col">
      {folds && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
          className={cn(
            // OpenBot's steps header (2026-12-13): quiet grey words that turn
            // white under the pointer at once, and a 12px chevron.
            "group/fold -mx-1 flex h-7 items-center gap-2 self-start rounded-md px-1 text-xs font-medium leading-5 text-text-tertiary hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          <span className="grid size-5 place-items-center">
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3 text-text-tertiary transition-transform duration-fast ease-apple group-hover/fold:text-text-primary motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
          </span>
          {toolSummary(steps)}
        </button>
      )}
      <AnimatePresence initial={false}>
        {shown.length > 0 && (
          // Opening a fold grows the list into place over 240ms, as OpenBot's
          // does, instead of popping it in; closing folds it back up.
          <motion.div
            key="steps"
            className="relative flex flex-col overflow-hidden"
            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={
              reduced
                ? { opacity: 0, transition: CROSSFADE }
                : { height: 0, opacity: 0, transition: FOLD }
            }
            transition={reduced ? CROSSFADE : FOLD}
          >
            {shown.length > 1 && (
              // The rail, from the first icon's middle to the last one's.
              <span
                aria-hidden
                className="absolute bottom-3.5 left-2.5 top-3.5 w-px bg-border"
              />
            )}
            <AnimatePresence initial={false}>
              {shown.map((step, index) => (
                <motion.div
                  key={step.index}
                  initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, transition: { duration: 0.1 } }}
                  transition={
                    reduced
                      ? CROSSFADE
                      : {
                          ...STEP,
                          delay: open ? Math.min(index, 8) * 0.018 : 0,
                        }
                  }
                >
                  <ChatToolLine
                    name={step.name}
                    detail={step.detail}
                    saved={step.saved}
                  />
                </motion.div>
              ))}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** Back to the newest words, floating over the chat once the person scrolls up. */
export function BackToNewest({
  show,
  onJump,
}: {
  show: boolean;
  onJump: () => void;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    // Centred by a full-width strip, so the pill sizes to its words and
    // keeps its own padding; the strip lets clicks through around it.
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
      <AnimatePresence>
        {show && (
          <motion.button
            type="button"
            onClick={onJump}
            initial={
              reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.96 }
            }
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.96 }}
            transition={reduced ? CROSSFADE : MESSAGE}
            className={cn(
              "pointer-events-auto flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-background/90 pl-2.5 pr-3.5 text-xs font-medium text-text-secondary shadow-float backdrop-blur-md transition-colors hover:text-text-primary active:scale-[0.97]",
              KM_FOCUS,
            )}
          >
            <ArrowDown aria-hidden className="size-3.5 flex-none" />
            Back to newest
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}
