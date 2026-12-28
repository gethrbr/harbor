/**
 * A chat opens on its newest words and stays on them while the chat grows
 * (the full transcript landing after Harbor's short copy, a reply streaming
 * in, the box under it settling), until the PERSON scrolls up to read. Back
 * at the foot, it follows again.
 *
 * Only a person's scroll unpins: a wheel, a touch, a key, or a drag on the
 * scrollbar. The browser also fires `scroll` on its own (clamping scrollTop
 * when content changes, scroll anchoring, our own writes), and reading those
 * as "the person scrolled up" is what used to open long chats at the top.
 */
import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Within this many px of the foot counts as at the foot. */
export const FOOT_SLACK = 32;

/** How long after a wheel, touch, key or pointer press a scroll counts as the person's. */
export const INTENT_MS = 1000;

/**
 * Fired on the scroller by a key that scrolls it from elsewhere (PageUp in
 * the box, page-regions.ts): counts as the person's, as a key on the pane does.
 */
export const CHAT_SCROLL_INTENT = "harbor:chat-scroll-intent";

export interface FollowState {
  /** Following the foot. */
  pinned: boolean;
  /** When the person last did something that scrolls, in ms. */
  intentAt: number;
  /** Where the last scroll left the chat (`scrollTop`) and how tall it was, in px. */
  top: number;
  height: number;
}

/** Where a scroller stands when it fires `scroll`. */
export interface ScrollSpot {
  /** `scrollTop`. */
  top: number;
  /** `scrollHeight`. */
  height: number;
  /** px above the foot. */
  distance: number;
}

export function followStart(): FollowState {
  return {
    pinned: true,
    intentAt: Number.NEGATIVE_INFINITY,
    top: 0,
    height: 0,
  };
}

/** The person touched the wheel, the screen, a key or the scrollbar. */
export function noteIntent(state: FollowState, now: number): FollowState {
  return { ...state, intentAt: now };
}

/**
 * A scroll happened. The person moving up unpins at once, even inside the
 * foot's slack: a trackpad scrolls a few px at a time, so waiting for the
 * slack to be crossed snapped every step back down. "Moving up" is read from
 * `scrollTop` falling while the chat did not shrink, never from the distance
 * to the foot, which also grows when a reply streams in under a trackpad
 * still coasting, and that must not unpin. At the foot it pins; anything
 * else leaves it as it was.
 */
export function onScrolled(
  state: FollowState,
  spot: ScrollSpot,
  now: number,
): FollowState {
  const byPerson = now - state.intentAt <= INTENT_MS;
  const next = { ...state, top: spot.top, height: spot.height };
  const movedUp = spot.top < state.top && spot.height >= state.height;
  if (byPerson && movedUp) return { ...next, pinned: false };
  if (spot.distance <= FOOT_SLACK) return { ...next, pinned: true };
  return next;
}

/** True for a key that moves a focused pane up or down (arrows, paging, space). */
function movesThePane(key: string): boolean {
  return /^(?:Arrow(?:Up|Down)|Page(?:Up|Down)|Home|End| )$/.test(key);
}

function distanceOf(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

/**
 * Keeps `scroller` on its foot as `content` grows. Returns whether the person
 * has scrolled away (for the pill that takes the reader back down) and a way back that glides.
 */
export function useFollowFoot(reduced: boolean): {
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  away: boolean;
  jumpToFoot: () => void;
} {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const state = useRef<FollowState>(followStart());
  const [away, setAway] = useState(false);
  const glide = useRef<number | null>(null);

  const cancelGlide = useCallback(() => {
    if (glide.current !== null) cancelAnimationFrame(glide.current);
    glide.current = null;
  }, []);

  const stick = useCallback(() => {
    const el = scrollerRef.current;
    if (el && state.current.pinned && glide.current === null) {
      el.scrollTop = el.scrollHeight;
      // Record the programmatic scroll position so a small upward gesture right
      // after streaming grows the pane still reads as `spot.top < state.top`.
      state.current = {
        ...state.current,
        top: el.scrollTop,
        height: el.scrollHeight,
      };
    }
  }, []);

  // Every commit (the first draw, the transcript replacing Harbor's short
  // copy, a streamed chunk) lands at the foot before it is painted, without
  // waiting for a frame: a window in the background gets no frames.
  useLayoutEffect(stick);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    const content = contentRef.current;
    if (!el) return;
    const toFoot = stick;

    const intent = (): void => {
      cancelGlide();
      state.current = noteIntent(state.current, performance.now());
    };
    // A press counts only on the scrollbar, not on the words (selecting
    // text or pressing Copy must not unpin).
    const onPress = (event: PointerEvent): void => {
      if (event.offsetX >= el.clientWidth) intent();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (movesThePane(event.key)) intent();
    };
    const onScroll = (): void => {
      state.current = onScrolled(
        state.current,
        {
          top: el.scrollTop,
          height: el.scrollHeight,
          distance: distanceOf(el),
        },
        performance.now(),
      );
      // A scroll the browser made on its own (content changing) never
      // leaves a pinned chat off its foot.
      if (state.current.pinned && distanceOf(el) > 1) toFoot();
      setAway(!state.current.pinned);
    };
    el.addEventListener("wheel", intent, { passive: true });
    el.addEventListener("touchstart", intent, { passive: true });
    el.addEventListener("touchmove", intent, { passive: true });
    el.addEventListener("pointerdown", onPress);
    el.addEventListener("keydown", onKey);
    el.addEventListener(CHAT_SCROLL_INTENT, intent);
    el.addEventListener("scroll", onScroll, { passive: true });

    const watch = new ResizeObserver(toFoot);
    watch.observe(el);
    if (content) watch.observe(content);
    return () => {
      cancelGlide();
      watch.disconnect();
      el.removeEventListener("wheel", intent);
      el.removeEventListener("touchstart", intent);
      el.removeEventListener("touchmove", intent);
      el.removeEventListener("pointerdown", onPress);
      el.removeEventListener("keydown", onKey);
      el.removeEventListener(CHAT_SCROLL_INTENT, intent);
      el.removeEventListener("scroll", onScroll);
    };
  }, [stick, cancelGlide]);

  const jumpToFoot = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    cancelGlide();
    state.current = {
      ...followStart(),
      top: state.current.top,
      height: state.current.height,
    };
    setAway(false);
    if (reduced) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    // A glide that eases into the foot (a quarter of the way each frame),
    // re-aimed every frame in case the chat grows on the way.
    const step = (): void => {
      const target = el.scrollHeight - el.clientHeight;
      const gap = target - el.scrollTop;
      if (Math.abs(gap) < 1) {
        el.scrollTop = target;
        glide.current = null;
        return;
      }
      el.scrollTop += gap * 0.22 + Math.sign(gap);
      glide.current = requestAnimationFrame(step);
    };
    glide.current = requestAnimationFrame(step);
  }, [reduced, cancelGlide]);

  return { scrollerRef, contentRef, away, jumpToFoot };
}
