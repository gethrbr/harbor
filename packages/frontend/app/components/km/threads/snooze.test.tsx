import { describe, expect, it } from "vitest";

import { snoozeOptions, untilLabel } from "./snooze";
import {
  archiveThread,
  isArchived,
  NO_MARKS,
  parseMarks,
  snoozedUntil,
  snoozeThread,
  wakeSnoozed,
} from "./thread-marks";

// Thursday 11 December 2026, 14:30 local time.
const NOW = new Date(2026, 11, 10, 14, 30);

describe("snooze times", () => {
  it("offers an hour, tonight, tomorrow morning and next week", () => {
    const options = snoozeOptions(NOW, 1);
    expect(options.map((option) => option.label)).toEqual([
      "In an hour",
      "Tonight",
      "Tomorrow morning",
      "Next week",
    ]);
    expect(options[0]?.until).toEqual(new Date(2026, 11, 10, 15, 30));
    expect(options[1]?.until).toEqual(new Date(2026, 11, 10, 19, 0));
    expect(options[2]?.until).toEqual(new Date(2026, 11, 11, 9, 0));
    // Week starting Monday: Monday 14 December, 09:00.
    expect(options[3]?.until).toEqual(new Date(2026, 11, 14, 9, 0));
  });

  it("starts next week on the person's first day (Sunday in Israel)", () => {
    const week = snoozeOptions(NOW, 7).at(-1);
    expect(week?.until).toEqual(new Date(2026, 11, 13, 9, 0));
    // On that first day itself, next week is seven days on.
    const sunday = new Date(2026, 11, 13, 10, 0);
    expect(snoozeOptions(sunday, 7).at(-1)?.until).toEqual(
      new Date(2026, 11, 20, 9, 0),
    );
  });

  it("leaves out Tonight from an hour before the evening", () => {
    const late = new Date(2026, 11, 10, 18, 15);
    expect(snoozeOptions(late, 1).map((option) => option.choice)).toEqual([
      "hour",
      "tomorrow",
      "week",
    ]);
  });

  it("says the time today, the weekday this week, the date beyond", () => {
    expect(untilLabel(new Date(2026, 11, 10, 19, 0), NOW, "en-GB")).toBe(
      "19:00",
    );
    expect(untilLabel(new Date(2026, 11, 11, 9, 0), NOW, "en-GB")).toBe(
      "Fri 09:00",
    );
    expect(untilLabel(new Date(2026, 11, 24, 9, 0), NOW, "en-GB")).toBe(
      "24 Dec 09:00",
    );
  });
});

describe("a snoozed thread", () => {
  const thread = { id: "t1", at: new Date(2026, 11, 10, 14, 0).toISOString() };
  const until = new Date(2026, 11, 10, 19, 0);

  it("is done until then, unpinned, and kept across a restart", () => {
    const pinned = { ...NO_MARKS, pinned: ["t1"] };
    const marks = snoozeThread(pinned, "t1", until, NOW);
    expect(isArchived(thread, marks)).toBe(true);
    expect(marks.pinned).toEqual([]);
    expect(snoozedUntil("t1", marks)).toEqual(until);
    const kept = parseMarks(JSON.stringify(marks));
    expect(snoozedUntil("t1", kept)).toEqual(until);
  });

  it("comes back unread when the time comes, and not before", () => {
    const marks = snoozeThread(NO_MARKS, "t1", until, NOW);
    expect(wakeSnoozed(marks, new Date(2026, 11, 10, 18, 59))).toBe(marks);
    const woken = wakeSnoozed(marks, new Date(2026, 11, 10, 19, 0));
    expect(isArchived(thread, woken)).toBe(false);
    expect(woken.unread).toEqual(["t1"]);
    expect(snoozedUntil("t1", woken)).toBeNull();
  });

  it("ends when marked done or brought back by hand, and wakes nothing then", () => {
    const marks = snoozeThread(NO_MARKS, "t1", until, NOW);
    const back = archiveThread(marks, "t1", false, NOW);
    expect(snoozedUntil("t1", back)).toBeNull();
    const done = archiveThread(marks, "t1", true, NOW);
    expect(snoozedUntil("t1", done)).toBeNull();
    expect(wakeSnoozed(done, new Date(2027, 0, 1)).unread).toEqual([]);
  });

  it("reads marks kept before snoozing existed", () => {
    expect(parseMarks('{"pinned":["a"]}').snoozed).toBeUndefined();
    expect(snoozedUntil("a", { ...NO_MARKS, snoozed: undefined })).toBeNull();
  });
});
