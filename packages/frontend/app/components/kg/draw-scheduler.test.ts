import { describe, expect, it, vi } from "vitest";

import {
  createAliveClock,
  createDrawScheduler,
  type FrameSource,
} from "./draw-scheduler";

/** Frames that run only when the test says so, one browser frame per `tick`. */
function fakeFrames(): FrameSource & {
  tick: () => void;
  booked: () => number;
} {
  let next = 1;
  let queue = new Map<number, FrameRequestCallback>();
  return {
    request: (callback) => {
      const handle = next++;
      queue.set(handle, callback);
      return handle;
    },
    cancel: (handle) => {
      queue.delete(handle);
    },
    // Like the browser: a frame booked while this one runs waits for the next.
    tick: () => {
      const running = queue;
      queue = new Map();
      for (const callback of running.values()) callback(0);
    },
    booked: () => queue.size,
  };
}

describe("createDrawScheduler", () => {
  it("draws once for a burst of requests", () => {
    const frames = fakeFrames();
    const draw = vi.fn(() => false);
    const scheduler = createDrawScheduler(draw, frames);

    scheduler.request();
    scheduler.request();
    scheduler.request();
    expect(frames.booked()).toBe(1);

    frames.tick();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it("stops booking frames once nothing is moving", () => {
    const frames = fakeFrames();
    let moving = 3;
    const draw = vi.fn(() => moving-- > 0);
    const scheduler = createDrawScheduler(draw, frames);

    scheduler.request();
    for (let i = 0; i < 10; i++) frames.tick();

    // Three frames still moving, then the frame that found it settled.
    expect(draw).toHaveBeenCalledTimes(4);
    expect(frames.booked()).toBe(0);
  });

  it("wakes on the next request after going idle", () => {
    const frames = fakeFrames();
    const draw = vi.fn(() => false);
    const scheduler = createDrawScheduler(draw, frames);

    scheduler.request();
    frames.tick();
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(1);

    scheduler.request();
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it("books the next frame for a request made during a draw", () => {
    const frames = fakeFrames();
    let scheduler: ReturnType<typeof createDrawScheduler> | null = null;
    let first = true;
    const draw = vi.fn(() => {
      if (first) scheduler?.request();
      first = false;
      return false;
    });
    scheduler = createDrawScheduler(draw, frames);

    scheduler.request();
    frames.tick();
    expect(frames.booked()).toBe(1);
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it("draws nothing after cancel, and can be woken again", () => {
    const frames = fakeFrames();
    const draw = vi.fn(() => true);
    const scheduler = createDrawScheduler(draw, frames);

    scheduler.request();
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(1);

    scheduler.cancel();
    frames.tick();
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(frames.booked()).toBe(0);

    scheduler.request();
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(2);
  });
});

describe("createAliveClock", () => {
  it("counts wall time only between running reads", () => {
    const clock = createAliveClock();

    expect(clock.read(1_000, true)).toBe(0);
    expect(clock.read(1_016, true)).toBe(16);
    expect(clock.read(1_032, true)).toBe(32);
  });

  it("stands still while resting, and carries on without the gap", () => {
    const clock = createAliveClock();
    clock.read(0, true);
    clock.read(500, true);

    // The resting read holds the last running time.
    expect(clock.read(516, false)).toBe(500);
    expect(clock.read(30_000, false)).toBe(500);
    // Waking resumes from there: the rest is not counted, not even its tail.
    expect(clock.read(60_000, true)).toBe(500);
    expect(clock.read(60_016, true)).toBe(516);
  });
});

/**
 * The bridge lights on `/graph`, reduced to their timing: each frame reads the
 * clock, running while the last input is recent, and books the next frame only
 * while running. This is the contract `KgGraphView.render` keeps.
 */
describe("a resting animation on the scheduler", () => {
  const REST_AFTER = 10_000;

  function lights() {
    const frames = fakeFrames();
    const clock = createAliveClock();
    let wall = 0;
    let lastInput = 0;
    const drawnAt: number[] = [];
    const scheduler = createDrawScheduler(() => {
      const running = wall - lastInput < REST_AFTER;
      drawnAt.push(clock.read(wall, running));
      return running;
    }, frames);
    return {
      frames,
      drawnAt,
      /** One browser frame, `ms` after the last. */
      frame: (ms = 16) => {
        wall += ms;
        frames.tick();
      },
      input: () => {
        lastInput = wall;
        scheduler.request();
      },
    };
  }

  it("stops booking frames once the reader has been away for the window", () => {
    const map = lights();
    map.input();
    for (let i = 0; i < 1_000; i++) map.frame();

    expect(map.frames.booked()).toBe(0);
    // 16 ms frames from the input: the 625th lands on 10 s, draws once more
    // at rest, and books nothing after it.
    expect(map.drawnAt).toHaveLength(625);
  });

  it("rests frozen, and wakes where it stopped, not ahead by the rest", () => {
    const map = lights();
    map.input();
    for (let i = 0; i < 1_000; i++) map.frame();
    const frozen = map.drawnAt[map.drawnAt.length - 1];
    // The resting frame repeats the last running one, so nothing jumps.
    expect(frozen).toBe(map.drawnAt[map.drawnAt.length - 2]);

    map.frame(60_000);
    map.input();
    map.frame();
    map.frame();

    expect(map.drawnAt.slice(-2)).toEqual([frozen, frozen + 16]);
  });
});
