import { describe, expect, it } from "vitest";

import type { ThreadDetail, ThreadMessage } from "./model";
import { readHoldsAnswer, readTakesOver, RETIRE_ANYWAY_MS } from "./run-retire";

const SENT = "2026-12-13T13:15:00.000Z";

function detail(messages: ThreadMessage[]): ThreadDetail {
  return {
    id: "s1",
    vendor: "copilot",
    source: "transcript",
    messages,
    events: [],
    truncated: false,
  };
}

const run = { prompt: "handoff pick", sentAt: SENT };

describe("when a finished answer gives way to the chat as read", () => {
  it("waits while the read holds nothing yet, as a chat file written late", () => {
    expect(readHoldsAnswer(detail([]), run)).toBe(false);
    expect(readHoldsAnswer(undefined, run)).toBe(false);
  });

  it("waits while the read holds the message but not the reply", () => {
    const read = detail([
      { role: "agent", text: "Earlier reply.", at: "2026-12-13T13:00:00.000Z" },
      { role: "user", text: "handoff pick", at: "2026-12-13T13:15:01.000Z" },
    ]);
    expect(readHoldsAnswer(read, run)).toBe(false);
  });

  it("gives way once a reply stamped after the send is read", () => {
    const read = detail([
      { role: "user", text: "handoff pick", at: "2026-12-13T13:15:01.000Z" },
      { role: "agent", text: "Picked it up.", at: "2026-12-13T13:15:09.000Z" },
    ]);
    expect(readHoldsAnswer(read, run)).toBe(true);
  });

  it("finds the reply by the words sent when the agent stamps no times", () => {
    const read = detail([
      { role: "user", text: "first ask", at: null },
      { role: "agent", text: "First reply.", at: null },
      { role: "user", text: "handoff  pick", at: null },
      { role: "agent", text: "Picked it up.", at: null },
    ]);
    expect(readHoldsAnswer(read, run)).toBe(true);
    const notYet = detail([
      { role: "user", text: "first ask", at: null },
      { role: "agent", text: "First reply.", at: null },
    ]);
    expect(readHoldsAnswer(notYet, run)).toBe(false);
  });

  it("never takes the end of the answer before for this one (Send now goes seconds after it)", () => {
    const read = detail([
      { role: "user", text: "first ask", at: "2026-12-13T13:14:00.000Z" },
      { role: "agent", text: "Working on it.", at: "2026-12-13T13:14:58.000Z" },
    ]);
    expect(readHoldsAnswer(read, run)).toBe(false);
  });

  it("never takes the reply to an earlier message in the same words for this one", () => {
    // "continue" sent again, and the chat file not written yet: the read holds
    // only the first "continue" and its reply, from minutes before.
    const again = { prompt: "continue", sentAt: SENT };
    const read = detail([
      { role: "user", text: "continue", at: "2026-12-13T13:10:00.000Z" },
      { role: "agent", text: "Carried on.", at: "2026-12-13T13:10:30.000Z" },
    ]);
    expect(readHoldsAnswer(read, again)).toBe(false);
    // Nor a short earlier message the new one starts with.
    const longer = { prompt: "yes, and run the tests too", sentAt: SENT };
    const short = detail([
      { role: "user", text: "yes", at: "2026-12-13T13:10:00.000Z" },
      { role: "agent", text: "Done.", at: "2026-12-13T13:10:30.000Z" },
    ]);
    expect(readHoldsAnswer(short, longer)).toBe(false);
  });

  it("never takes an older reply for this one", () => {
    const read = detail([
      { role: "user", text: "something else", at: "2026-12-13T12:00:00.000Z" },
      { role: "agent", text: "Old reply.", at: "2026-12-13T12:00:05.000Z" },
    ]);
    expect(readHoldsAnswer(read, run)).toBe(false);
  });
});

describe("when the chat as read takes the finished answer's place", () => {
  const ended = Date.parse("2026-12-13T13:16:00.000Z");
  const finished = { prompt: "handoff pick", sentAt: SENT, heardAt: ended };
  const later = ended + RETIRE_ANYWAY_MS + 60_000;
  // The copy read just after the send: your message, no reply yet.
  const sentOnly = detail([
    { role: "user", text: "handoff pick", at: "2026-12-13T13:15:01.000Z" },
  ]);

  it("keeps the answer when you come back to the chat and only a copy from before its end is kept", () => {
    const readBeforeEnd = Date.parse("2026-12-13T13:15:02.000Z");
    expect(readTakesOver(sentOnly, readBeforeEnd, finished, later)).toBe(false);
  });

  it("gives way to a read after the end once the answer is long done, though the check cannot find it", () => {
    expect(readTakesOver(sentOnly, ended + 1_000, finished, later)).toBe(true);
    // Not yet while the answer just ended: the agent may write its file late.
    expect(
      readTakesOver(sentOnly, ended + 1_000, finished, ended + 2_000),
    ).toBe(false);
  });

  it("gives way at once to a read that holds the answer, and never to no read", () => {
    const answered = detail([
      { role: "user", text: "handoff pick", at: "2026-12-13T13:15:01.000Z" },
      { role: "agent", text: "Picked it up.", at: "2026-12-13T13:15:09.000Z" },
    ]);
    expect(readTakesOver(answered, ended, finished, ended)).toBe(true);
    expect(readTakesOver(undefined, later, finished, later)).toBe(false);
  });
});
