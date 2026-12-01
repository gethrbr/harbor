/**
 * Draw a canvas when something on it changed, and not otherwise.
 *
 * `request()` books one frame; any number of requests before it runs are
 * that same frame. The frame calls `draw`, which answers whether anything it
 * just drew is still moving, and only then is the next frame booked. So a
 * still picture costs nothing, and the next input wakes it.
 *
 * Pure (no React, no canvas), so it is tested on its own.
 */

/** Where frames come from: the browser's animation frames, or a test's. */
export interface FrameSource {
  request: (callback: FrameRequestCallback) => number;
  cancel: (handle: number) => void;
}

export interface DrawScheduler {
  /** Book a frame, unless one is booked already. */
  request: () => void;
  /** Drop the booked frame. A later `request` books a fresh one. */
  cancel: () => void;
}

/** Looked up per call, so importing this module never touches `window`. */
const ANIMATION_FRAMES: FrameSource = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
};

/**
 * @param draw paints one frame; returns `true` while something on it is still
 *   moving (an animation mid-flight), which books the next frame.
 */
export function createDrawScheduler(
  draw: () => boolean,
  frames: FrameSource = ANIMATION_FRAMES,
): DrawScheduler {
  let booked: number | null = null;

  const frame = (): void => {
    // Cleared before drawing, so a request made during the draw books the
    // next frame rather than vanishing into this one.
    booked = null;
    if (draw()) request();
  };

  const request = (): void => {
    if (booked == null) booked = frames.request(frame);
  };

  const cancel = (): void => {
    if (booked == null) return;
    frames.cancel(booked);
    booked = null;
  };

  return { request, cancel };
}

/**
 * Time for an animation that can rest: it advances only while running.
 *
 * An animation driven straight off `performance.now()` that stops drawing
 * and later starts again jumps ahead by however long it was stopped. Read
 * from this clock instead, it carries on from exactly where it stopped.
 */
export interface AliveClock {
  /**
   * The running time so far, read at `wallNow`. The span since the previous
   * read counts only when both reads were `running`.
   */
  read: (wallNow: number, running: boolean) => number;
}

export function createAliveClock(): AliveClock {
  let alive = 0;
  let runningSince: number | null = null;
  return {
    read: (wallNow, running) => {
      if (running && runningSince != null) alive += wallNow - runningSince;
      runningSince = running ? wallNow : null;
      return alive;
    },
  };
}
