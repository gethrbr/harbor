/**
 * Switching chats the way Linear switches issues: the chat you were reading
 * stays on screen until the next one is read, so a quick read swaps one
 * finished chat for another with nothing grey between them. The page dims
 * what it holds after 150ms (a read that slow is worth a sign) and stops
 * holding after `HOLD_MS`, when the next chat shows its own skeleton, so an
 * old chat never sits for long under a newly picked row.
 */
import { useEffect, useRef, useState } from "react";

/** How long the last chat may stand in for the next one, in ms. */
export const HOLD_MS = 1000;

export interface HeldView {
  /** What to draw: the last ready view while held, else the one drawn now. */
  view: React.ReactNode;
  /** True while the last view stands in for one still being read. */
  held: boolean;
  /** True once the hold ran out on this read: its skeleton shows at once. */
  waited: boolean;
}

/**
 * `key` names what is shown (a chat's id, the new-chat page), or is null for
 * a view not worth holding (the page's empty state); `ready` says
 * whether the view `draw` returns has its content. A view that was ready is held while the
 * next key reads, for up to `HOLD_MS`. Nothing is held on the first view,
 * which shows its own skeleton.
 */
export function useHeldView(
  key: string | null,
  ready: boolean,
  /** Draws the view; `waited` is true once the hold ran out on this read. */
  draw: (waited: boolean) => React.ReactNode,
  holdMs: number = HOLD_MS,
): HeldView {
  // What the last render showed, and whether it had its content: only a
  // ready view is held, never one from two switches ago.
  const last = useRef<{
    key: string;
    view: React.ReactNode;
    ready: boolean;
  } | null>(null);
  // Each time the key changes is a new read, with its own hold; a key seen
  // before (back to an earlier chat) starts a fresh one.
  const episode = useRef<{ key: string | null; id: number }>({ key, id: 0 });
  if (episode.current.key !== key) {
    episode.current = { key, id: episode.current.id + 1 };
  }
  const id = episode.current.id;
  // The read whose hold ran out.
  const [expired, setExpired] = useState<number | null>(null);
  const reading = !ready;
  useEffect(() => {
    if (!reading) return;
    const timer = window.setTimeout(() => setExpired(id), holdMs);
    return () => window.clearTimeout(timer);
  }, [id, reading, holdMs]);

  const previous = last.current;
  const switched = previous !== null && previous.key !== key;
  if (!ready && switched && previous.ready && expired !== id) {
    // The last chat stands in; `last` keeps it until this one is ready.
    return { view: previous.view, held: true, waited: false };
  }
  // A skeleton was already showing (the last chat was still being read):
  // this one's shows at once, so the column never goes blank between them.
  const waited = !ready && (expired === id || (switched && !previous.ready));
  const view = draw(waited);
  last.current = key === null ? null : { key, view, ready };
  return { view, held: false, waited };
}
