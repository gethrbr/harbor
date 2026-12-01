import { describe, expect, it } from "vitest";

import { mergeBatches, settleAll, summarizeBatch } from "./batch";

describe("settleAll", () => {
  it("counts the writes that landed when one rejects", async () => {
    const result = await settleAll([
      () => Promise.resolve("ok"),
      () => Promise.reject(new Error("403")),
      () => Promise.resolve("ok"),
    ]);

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(1);
  });

  it("runs every task: a rejection does not short-circuit the rest", async () => {
    const ran: number[] = [];
    await settleAll([
      () => {
        ran.push(1);
        return Promise.reject(new Error("first"));
      },
      () => {
        ran.push(2);
        return Promise.resolve("ok");
      },
    ]);

    expect(ran).toEqual([1, 2]);
  });

  it("keeps the first rejection for logging and reports none when all pass", async () => {
    const clean = await settleAll([() => Promise.resolve(1)]);
    expect(clean).toEqual({ succeeded: 1, failed: 0 });

    const dirty = await settleAll([() => Promise.reject(new Error("boom"))]);
    expect((dirty.firstError as Error).message).toBe("boom");
  });
});

describe("mergeBatches", () => {
  it("sums both axes and carries a failure through", () => {
    const merged = mergeBatches([
      { succeeded: 3, failed: 0 },
      { succeeded: 0, failed: 2, firstError: new Error("bulk 403") },
      { succeeded: 1, failed: 0 },
    ]);

    expect(merged.succeeded).toBe(4);
    expect(merged.failed).toBe(2);
    expect((merged.firstError as Error).message).toBe("bulk 403");
  });
});

describe("summarizeBatch", () => {
  it("reports a clean batch as a success", () => {
    expect(
      summarizeBatch({ verb: "Approved", written: 19, failed: 0 }),
    ).toEqual({ text: "Approved 19", tone: "success" });
  });

  it("reports a partial failure as a partial failure", () => {
    expect(
      summarizeBatch({ verb: "Approved", written: 17, failed: 2 }),
    ).toEqual({ text: "Approved 17 · 2 failed", tone: "error" });
  });

  it("does not read as a success when nothing was written", () => {
    expect(summarizeBatch({ verb: "Approved", written: 0, failed: 3 })).toEqual(
      {
        text: "3 failed",
        tone: "error",
      },
    );
  });

  it("says 'Nothing to do' rather than an empty sentence", () => {
    expect(
      summarizeBatch({ verb: "Dismissed", written: 0, failed: 0 }),
    ).toEqual({ text: "Nothing to do", tone: "info" });
  });
});
