import { describe, expect, it } from "vitest";

import {
  FOOT_SLACK,
  followStart,
  INTENT_MS,
  noteIntent,
  onScrolled,
  type FollowState,
  type ScrollSpot,
} from "./follow";

/** A chat 2,000 px tall in a 600 px window, `distance` px above its foot. */
function at(distance: number, height = 2000): ScrollSpot {
  return { top: height - 600 - distance, height, distance };
}

/** Pinned at the foot of a 2,000 px chat, as a first draw leaves it. */
function atFoot(): FollowState {
  return onScrolled(followStart(), at(0), 0);
}

describe("following the foot of a chat", () => {
  it("opens pinned to the foot", () => {
    expect(followStart().pinned).toBe(true);
  });

  it("stays pinned when the browser scrolls on its own", () => {
    // The transcript replacing Harbor's short copy clamps scrollTop and
    // fires a scroll far from the foot, with no person behind it.
    const state = onScrolled(atFoot(), at(1000), 1000);
    expect(state.pinned).toBe(true);
  });

  it("unpins when the person scrolls up", () => {
    const touched = noteIntent(atFoot(), 1000);
    expect(onScrolled(touched, at(400), 1100).pinned).toBe(false);
  });

  it("unpins on a trackpad's small first step up, inside the foot's slack", () => {
    // A trackpad moves a few px per scroll event; each one used to be read as
    // "still at the foot" and snapped back, so the chat could not scroll up.
    const touched = noteIntent(atFoot(), 1000);
    const step = onScrolled(touched, at(4), 1010);
    expect(step.pinned).toBe(false);
    expect(onScrolled(step, at(9), 1020).pinned).toBe(false);
  });

  it("stays pinned when a reply grows under a trackpad still coasting", () => {
    // The chat grew 300 px (no scroll event), then a coasting trackpad fires
    // one: the foot is farther away, but the person did not move up.
    const touched = noteIntent(atFoot(), 1000);
    const grown = { top: 1400, height: 2300, distance: 300 };
    expect(onScrolled(touched, grown, 1050).pinned).toBe(true);
  });

  it("stays pinned when the chat shrinks under the person's touch", () => {
    // The live answer stepping aside shortens the chat; the browser clamps
    // scrollTop down. That is not the person scrolling up.
    const touched = noteIntent(atFoot(), 1000);
    const shrunk = { top: 1100, height: 1700, distance: 0 };
    expect(onScrolled(touched, shrunk, 1050).pinned).toBe(true);
  });

  it("pins again when the person scrolls back down into the slack", () => {
    const touched = noteIntent(atFoot(), 0);
    const away = onScrolled(touched, at(200), 10);
    expect(away.pinned).toBe(false);
    expect(onScrolled(away, at(6), 20).pinned).toBe(true);
  });

  it("forgets a touch once it is old", () => {
    const touched = noteIntent(atFoot(), 1000);
    expect(onScrolled(touched, at(400), 1000 + INTENT_MS + 1).pinned).toBe(
      true,
    );
  });

  it("pins again once the person is back at the foot", () => {
    const away = onScrolled(noteIntent(atFoot(), 0), at(900), 10);
    expect(away.pinned).toBe(false);
    expect(onScrolled(away, at(FOOT_SLACK), 5000).pinned).toBe(true);
  });

  it("an unpinned chat stays where the person left it while it grows", () => {
    const away = onScrolled(noteIntent(atFoot(), 0), at(900), 10);
    expect(onScrolled(away, at(1400, 2500), 5000).pinned).toBe(false);
  });
});
