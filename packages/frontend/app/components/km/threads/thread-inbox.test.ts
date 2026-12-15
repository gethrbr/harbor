import { describe, expect, it } from "vitest";

import type { AgentThread } from "./model";
import type { RunEnds } from "./run-ends";
import {
  groupInbox,
  type InboxInput,
  inboxOrder,
  needsYouReason,
} from "./thread-inbox";

function thread(id: string, at: string): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor",
    branch: "main",
    cwd: "/Users/me/harbor",
    at,
    prompts: [{ text: `words of ${id}`, at }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
  };
}

const OLD = thread("old", "2026-12-08T09:00:00.000Z");
const MID = thread("mid", "2026-12-09T09:00:00.000Z");
const NEW = thread("new", "2026-12-10T09:00:00.000Z");
const SHELVED = thread("shelved", "2026-12-07T09:00:00.000Z");

const NONE: ReadonlySet<string> = new Set();
const AT = "2026-12-10T10:00:00.000Z";

function input(overrides: Partial<InboxInput> = {}): InboxInput {
  return {
    live: [NEW, MID, OLD],
    done: [SHELVED],
    pinned: [],
    waiting: NONE,
    ends: {},
    running: NONE,
    ...overrides,
  };
}

function ids(threads: readonly AgentThread[]): string[] {
  return threads.map((one) => one.id);
}

describe("needsYouReason", () => {
  const ends: RunEnds = {
    good: { at: AT, ok: true },
    bad: { at: AT, ok: false },
  };

  it("says why a chat needs you, an approval first", () => {
    const base = { waiting: new Set(["bad"]), ends, running: NONE };
    expect(needsYouReason("bad", base)).toBe("waiting");
    expect(needsYouReason("good", base)).toBe("finished");
    expect(needsYouReason("bad", { ...base, waiting: NONE })).toBe("failed");
    expect(needsYouReason("quiet", base)).toBeNull();
  });

  it("says a run that stopped on the agent's usage limit ran out, not failed", () => {
    const base = { waiting: NONE, running: NONE };
    const out: RunEnds = { out: { at: AT, ok: false, limit: true } };
    expect(needsYouReason("out", { ...base, ends: out })).toBe("ranOut");
  });

  it("leaves out a chat answering again, unless it waits on an approval", () => {
    const running = new Set(["good", "bad"]);
    expect(needsYouReason("good", { waiting: NONE, ends, running })).toBeNull();
    expect(
      needsYouReason("bad", { waiting: new Set(["bad"]), ends, running }),
    ).toBe("waiting");
  });
});

describe("groupInbox", () => {
  it("is the plain list, newest first, when nothing needs you", () => {
    const groups = groupInbox(input({ live: [OLD, NEW, MID] }));
    expect(ids(groups.needsYou)).toEqual([]);
    expect(ids(groups.rest)).toEqual(["new", "mid", "old"]);
    expect(ids(groups.done)).toEqual(["shelved"]);
  });

  it("leads with what needs you: waiting, then failed, then finished", () => {
    const groups = groupInbox(
      input({
        waiting: new Set(["old"]),
        ends: { new: { at: AT, ok: true }, mid: { at: AT, ok: false } },
      }),
    );
    expect(ids(groups.needsYou)).toEqual(["old", "mid", "new"]);
    expect(groups.reasons.get("old")).toBe("waiting");
    expect(groups.reasons.get("mid")).toBe("failed");
    expect(groups.reasons.get("new")).toBe("finished");
    expect(ids(groups.rest)).toEqual([]);
  });

  it("orders chats with the same reason newest first", () => {
    const groups = groupInbox(
      input({ ends: { old: { at: AT, ok: true }, new: { at: AT, ok: true } } }),
    );
    expect(ids(groups.needsYou)).toEqual(["new", "old"]);
  });

  it("keeps pinned chats under Needs you and above the rest, in pin order", () => {
    const groups = groupInbox(
      input({ pinned: ["old", "mid"], ends: { new: { at: AT, ok: true } } }),
    );
    expect(ids(groups.needsYou)).toEqual(["new"]);
    expect(ids(groups.pinned)).toEqual(["old", "mid"]);
    expect(ids(groups.rest)).toEqual([]);
  });

  it("a pinned chat that needs you shows once, under Needs you", () => {
    const groups = groupInbox(
      input({ pinned: ["mid"], waiting: new Set(["mid"]) }),
    );
    expect(ids(groups.needsYou)).toEqual(["mid"]);
    expect(ids(groups.pinned)).toEqual([]);
  });

  it("never folds a done chat that needs you away", () => {
    const groups = groupInbox(input({ waiting: new Set(["shelved"]) }));
    expect(ids(groups.needsYou)).toEqual(["shelved"]);
    expect(ids(groups.done)).toEqual([]);
  });

  it("lets a chat you marked done leave Needs you even though its run ended unseen", () => {
    const groups = groupInbox(
      input({ ends: { shelved: { at: AT, ok: true } } }),
    );
    expect(ids(groups.needsYou)).toEqual([]);
    expect(ids(groups.done)).toEqual(["shelved"]);
  });

  it("ignores ends and approvals for chats the filter left out", () => {
    const groups = groupInbox(
      input({
        waiting: new Set(["elsewhere"]),
        ends: { gone: { at: AT, ok: false } },
      }),
    );
    expect(ids(groups.needsYou)).toEqual([]);
  });
});

describe("inboxOrder", () => {
  it("walks Needs you, Pinned, the rest, and Done only while it is open", () => {
    const groups = groupInbox(
      input({ pinned: ["old"], ends: { mid: { at: AT, ok: true } } }),
    );
    expect(ids(inboxOrder(groups, false))).toEqual(["mid", "old", "new"]);
    expect(ids(inboxOrder(groups, true))).toEqual([
      "mid",
      "old",
      "new",
      "shelved",
    ]);
  });
});
