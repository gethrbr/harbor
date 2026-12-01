import { describe, expect, it, vi, beforeEach } from "vitest";

const post = vi.fn();
vi.mock("./axios", () => ({
  default: { post: (...args: unknown[]) => post(...args) },
}));

import {
  bulkApproveRecommendations,
  BULK_APPROVE_CHUNK,
} from "./recommendations";

interface Item {
  recommendationId: string;
}

/** The shape the endpoint answers with: a verdict per row. */
function reply(items: Item[], failedIds: string[] = []) {
  const results = items.map((i) =>
    failedIds.includes(i.recommendationId)
      ? {
          ok: false,
          recommendationId: i.recommendationId,
          status: 404,
          error: "Recommendation not found or already resolved",
        }
      : {
          ok: true,
          recommendationId: i.recommendationId,
          conventionId: `conv_${i.recommendationId}`,
        },
  );
  return {
    data: {
      data: {
        approved: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        results,
      },
    },
  };
}

const ids = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({ recommendationId: `rec_${i}` }));

describe("bulkApproveRecommendations", () => {
  beforeEach(() => {
    post.mockReset();
  });

  it("sends twelve rows as ONE request, not twelve", async () => {
    post.mockImplementation((_url: string, body: { items: Item[] }) =>
      Promise.resolve(reply(body.items)),
    );

    const result = await bulkApproveRecommendations("ws_1", ids(12));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe(
      "/workspaces/ws_1/context/recommendations/bulk-approve",
    );
    expect(post.mock.calls[0][1].items).toHaveLength(12);
    expect(result).toEqual({ succeeded: 12, failed: 0 });
  });

  it("reports both numbers when only some rows land", async () => {
    post.mockImplementation((_url: string, body: { items: Item[] }) =>
      Promise.resolve(reply(body.items, ["rec_1", "rec_3"])),
    );

    const result = await bulkApproveRecommendations("ws_1", ids(6));

    expect(result.succeeded).toBe(4);
    expect(result.failed).toBe(2);
    expect(result.firstError).toBe(
      "Recommendation not found or already resolved",
    );
  });

  it("chunks a select-all and merges the chunks into one verdict", async () => {
    post.mockImplementation((_url: string, body: { items: Item[] }) =>
      Promise.resolve(reply(body.items)),
    );

    const total = BULK_APPROVE_CHUNK * 2 + 20;
    const result = await bulkApproveRecommendations("ws_1", ids(total));

    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls.map((c) => c[1].items.length)).toEqual([
      BULK_APPROVE_CHUNK,
      BULK_APPROVE_CHUNK,
      20,
    ]);
    expect(result).toEqual({ succeeded: total, failed: 0 });
  });

  it("issues the chunks sequentially, never all at once", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    post.mockImplementation(async (_url: string, body: { items: Item[] }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 0));
      inFlight -= 1;
      return reply(body.items);
    });

    await bulkApproveRecommendations("ws_1", ids(BULK_APPROVE_CHUNK * 3));

    // Concurrent chunks would rebuild a smaller copy of the same pile-up.
    expect(maxInFlight).toBe(1);
  });

  it("keeps the writes a landed chunk made when a later chunk fails outright", async () => {
    let call = 0;
    post.mockImplementation((_url: string, body: { items: Item[] }) => {
      call += 1;
      if (call === 2) return Promise.reject(new Error("network"));
      return Promise.resolve(reply(body.items));
    });

    const result = await bulkApproveRecommendations(
      "ws_1",
      ids(BULK_APPROVE_CHUNK * 2),
    );

    expect(result.succeeded).toBe(BULK_APPROVE_CHUNK);
    expect(result.failed).toBe(BULK_APPROVE_CHUNK);
  });

  it("carries a retargeted row's scope on the same request", async () => {
    post.mockImplementation((_url: string, body: { items: Item[] }) =>
      Promise.resolve(reply(body.items)),
    );

    await bulkApproveRecommendations("ws_1", [
      { recommendationId: "rec_0" },
      {
        recommendationId: "rec_1",
        scopeLevel: "PROJECT",
        spaceId: "proj_9",
      },
    ]);

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1].items[1]).toEqual({
      recommendationId: "rec_1",
      scopeLevel: "PROJECT",
      spaceId: "proj_9",
    });
  });
});
