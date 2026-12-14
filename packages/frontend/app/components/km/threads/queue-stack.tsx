/**
 * "Up next": the messages waiting for the agent to finish, as a short tray
 * tucked behind the top edge of the box. Each row can be edited in place,
 * removed, sent now (which stops the agent first), and moved: drag it by its
 * grip, or focus the grip and press the up and down arrows. When the line is
 * paused (an error, or you stopped the agent) its head says why and offers
 * Resume.
 *
 * Motion: rows slide to their new places on a spring with no bounce, and the
 * tray grows and shrinks with them. Under reduced motion they only fade.
 */
import { useEffect, useRef, useState } from "react";

import {
  AnimatePresence,
  motion,
  Reorder,
  useDragControls,
} from "framer-motion";
import {
  CornerDownLeft,
  GripVertical,
  ImageIcon,
  Pencil,
  Play,
  X,
} from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { FADE, SLIDE, useCalm } from "./composer-motion";
import type { QueuedMessage, QueueView } from "./use-thread-run";

/** A small square key in a row: an icon, a name for screen readers and a tooltip. */
const ROW_KEY = cn(
  "grid size-6 flex-none place-items-center rounded-md text-text-tertiary transition-[background-color,color] duration-press",
  "hover:bg-highlight hover:text-text-primary motion-safe:active:scale-[0.94] [&>svg]:size-[13px]",
  KM_FOCUS,
);

function QueueRow({
  item,
  index,
  count,
  queue,
  onDragEnd,
}: {
  item: QueuedMessage;
  index: number;
  count: number;
  queue: QueueView;
  onDragEnd: () => void;
}): React.ReactElement {
  const calm = useCalm();
  const controls = useDragControls();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing) {
      field.current?.focus();
      field.current?.select();
    }
  }, [editing]);
  // Held while open: its turn waits for your words (`holdQueued`). Let go
  // after `save` has put them in.
  const hold = useRef(queue.hold);
  hold.current = queue.hold;
  useEffect(() => {
    if (!editing) return;
    hold.current?.(item.id);
    return () => hold.current?.(null);
  }, [editing, item.id]);

  const save = (): void => {
    setEditing(false);
    if (draft !== item.text) queue.edit(item.id, draft);
  };
  const words = item.text.replace(/\s+/g, " ").trim();
  const label =
    words ||
    `${item.images.length} image${item.images.length === 1 ? "" : "s"}`;

  return (
    <Reorder.Item
      as="li"
      value={item}
      dragListener={false}
      dragControls={controls}
      onDragEnd={onDragEnd}
      layout="position"
      initial={calm ? { opacity: 0 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, transition: { duration: 0.1 } }}
      transition={calm ? FADE : SLIDE}
      whileDrag={calm ? undefined : { scale: 1.015 }}
      className="group/row relative flex min-h-8 items-start gap-1 rounded-lg bg-background py-1 pl-0.5 pr-1 hover:bg-text-primary/[0.035] focus-within:bg-text-primary/[0.035]"
    >
      <button
        type="button"
        aria-label={`Move "${label}" in the line. Use the up and down arrows.`}
        title="Drag, or use the arrow keys"
        onPointerDown={(event) => {
          event.preventDefault();
          controls.start(event);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp" && index > 0) {
            event.preventDefault();
            queue.move(item.id, index - 1);
          } else if (event.key === "ArrowDown" && index < count - 1) {
            event.preventDefault();
            queue.move(item.id, index + 1);
          } else if (event.key === "Delete" || event.key === "Backspace") {
            event.preventDefault();
            queue.remove(item.id);
          }
        }}
        className={cn(ROW_KEY, "cursor-grab touch-none active:cursor-grabbing")}
      >
        <GripVertical aria-hidden />
      </button>
      {editing ? (
        <textarea
          ref={field}
          dir="auto"
          aria-label="Edit the waiting message"
          value={draft}
          rows={Math.min(4, Math.max(1, draft.split("\n").length))}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setDraft(item.text);
              setEditing(false);
            } else if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              save();
            }
          }}
          className="min-w-0 flex-1 resize-none rounded-md bg-muted px-1.5 py-[3px] text-xs leading-[18px] text-text-primary outline-none ring-1 ring-input"
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            setDraft(item.text);
            setEditing(true);
          }}
          title="Edit"
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-[3px] text-left text-xs leading-[18px]",
            KM_FOCUS,
          )}
        >
          {item.images.length > 0 && (
            <span className="inline-flex flex-none items-center gap-0.5 text-text-tertiary">
              <ImageIcon aria-hidden className="size-3" />
              <span className="text-2xs tabular-nums">
                {item.images.length}
              </span>
            </span>
          )}
          <span
            dir="auto"
            className={cn(
              "min-w-0 truncate",
              words ? "text-text-primary" : "text-text-tertiary",
            )}
          >
            {label}
          </span>
        </button>
      )}
      <div
        className={cn(
          "flex flex-none items-center gap-px",
          editing
            ? "hidden"
            : "opacity-0 transition-opacity duration-press group-hover/row:opacity-100 group-focus-within/row:opacity-100",
        )}
      >
        <button
          type="button"
          aria-label={`Edit "${label}"`}
          title="Edit"
          onClick={() => {
            setDraft(item.text);
            setEditing(true);
          }}
          className={ROW_KEY}
        >
          <Pencil aria-hidden />
        </button>
        <button
          type="button"
          aria-label={`Remove "${label}"`}
          title="Remove"
          onClick={() => queue.remove(item.id)}
          className={ROW_KEY}
        >
          <X aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => queue.sendNow(item.id)}
          title={
            index === 0
              ? "Stop the agent and send this now (Cmd+Shift+Enter)"
              : "Stop the agent and send this now"
          }
          className={cn(
            "ml-0.5 inline-flex h-6 flex-none items-center gap-1 rounded-md bg-text-primary/[0.06] px-1.5 text-2xs font-medium text-text-secondary transition-[background-color,color] duration-press",
            "hover:bg-text-primary hover:text-background motion-safe:active:scale-[0.96]",
            KM_FOCUS,
          )}
        >
          <CornerDownLeft aria-hidden className="size-3" />
          Send now
        </button>
      </div>
    </Reorder.Item>
  );
}

/** The waiting messages over the box. */
export function QueueStack({
  queue,
  agent,
}: {
  queue: QueueView;
  /** The agent's name, for the line that says when they go. */
  agent: string;
}): React.ReactElement {
  const calm = useCalm();
  // The order on screen follows a drag live; the queue takes it on release.
  const [order, setOrder] = useState<readonly QueuedMessage[]>(queue.items);
  const dragging = useRef(false);
  useEffect(() => {
    if (!dragging.current) setOrder(queue.items);
  }, [queue.items]);
  const shown = order.filter((item) => queue.items.includes(item));
  const count = queue.items.length;
  const latest = useRef(shown);
  latest.current = shown;

  return (
    <motion.section
      aria-label="Up next"
      initial={calm ? { opacity: 0 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={calm ? { opacity: 0 } : { opacity: 0, y: 8 }}
      transition={calm ? FADE : SLIDE}
      className="relative mx-3 -mb-px rounded-t-[12px] border border-b-0 border-border bg-background px-1 pb-1.5 pt-1"
    >
      <header className="flex h-7 min-w-0 items-center gap-1.5 px-2 text-xs">
        <span className="font-medium text-text-secondary">Up next</span>
        <span className="tabular-nums text-text-tertiary">{count}</span>
        <AnimatePresence initial={false} mode="wait">
          {queue.paused ? (
            <motion.span
              key="paused"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={FADE}
              className="ml-auto flex min-w-0 items-center gap-2"
            >
              <span
                role="status"
                className="min-w-0 truncate text-status-warning"
              >
                {queue.paused} The line is paused.
              </span>
              <button
                type="button"
                onClick={queue.resume}
                className={cn(
                  "inline-flex h-6 flex-none items-center gap-1 rounded-md bg-text-primary px-2 text-2xs font-medium text-background motion-safe:active:scale-[0.96]",
                  KM_FOCUS,
                )}
              >
                <Play aria-hidden className="size-3" />
                Resume
              </button>
            </motion.span>
          ) : (
            <motion.span
              key="flowing"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={FADE}
              className="ml-auto truncate text-text-tertiary"
            >
              Goes when {agent} is done
            </motion.span>
          )}
        </AnimatePresence>
      </header>
      <Reorder.Group
        as="ol"
        axis="y"
        values={shown as QueuedMessage[]}
        onReorder={(next: QueuedMessage[]) => {
          dragging.current = true;
          setOrder(next);
        }}
        className="quiet-scrollbar flex max-h-[9.5rem] flex-col gap-px overflow-y-auto"
      >
        <AnimatePresence initial={false}>
          {shown.map((item, index) => (
            <QueueRow
              key={item.id}
              item={item}
              index={index}
              count={count}
              queue={queue}
              onDragEnd={() => {
                dragging.current = false;
                const at = latest.current.indexOf(item);
                if (at !== queue.items.indexOf(item)) queue.move(item.id, at);
              }}
            />
          ))}
        </AnimatePresence>
      </Reorder.Group>
    </motion.section>
  );
}
