import { describe, expect, it, vi, beforeEach } from "vitest";

import type { AtomUsageResponse, AtomUsageRow } from "./context-overview";

const get = vi.fn();

vi.mock("./axios", () => ({
  default: { get: (...args: unknown[]) => get(...args) },
}));
vi.mock("../../stores/workspaces", () => ({ useWorkspaceStore: () => "ws" }));

const row = (n: number): AtomUsageRow => ({
  atomId: `a${n}`,
  served: 1,
  citableServed: 1,
  cited: 0,
  citeRate: 0,
  lastUsedAt: null,
  label: `atom ${n}`,
  kind: "convention",
  entityId: `e${n}`,
  status: "ACTIVE",
});

/** A server that holds `total` atoms and honours `limit`/`offset` faithfully. */
function serverWith(total: number, envelope: Partial<AtomUsageResponse> = {}) {
  const all = Array.from({ length: total }, (_, i) => row(i));
  return (_url: string, config: { params: Record<string, number> }) => {
    const { limit, offset } = config.params;
    return Promise.resolve({
      data: {
        success: true,
        data: {
          window: "30d",
          windowStart: "",
          windowEnd: "",
          surface: null,
          sort: "leastUsed",
          asOf: "2026-08-15T15:41:00.000Z",
          readiness: { daysWithSessions: 10, readyAfterDays: 30, ready: false },
          rows: all.slice(offset, offset + limit),
          total,
          truncated: false,
          excluded: {
            alwaysOnObservations: 0,
            nonCitingSessionObservations: 0,
          },
          ...envelope,
        } satisfies AtomUsageResponse,
      },
    });
  };
}

async function fetchViaHook(): Promise<AtomUsageResponse> {
  const { fetchAtomUsage } = await import("./context-overview");
  return fetchAtomUsage("ws", "30d", "leastUsed");
}

describe("fetchAtomUsage: every measured atom, not the first page of them", () => {
  beforeEach(() => {
    get.mockReset();
    vi.resetModules();
  });

  it("always sends an explicit limit: omitting it is the bug", async () => {
    get.mockImplementation(serverWith(10));

    await fetchViaHook();

    expect(get).toHaveBeenCalledTimes(1);
    const params = get.mock.calls[0][1].params;
    expect(params.limit).toBe(200);
    expect(params.offset).toBe(0);
  });

  it("pages until it holds every atom the endpoint reports", async () => {
    get.mockImplementation(serverWith(450));

    const result = await fetchViaHook();

    expect(get).toHaveBeenCalledTimes(3);
    expect(result.rows).toHaveLength(450);
    expect(result.truncated).toBe(false);
    // Contiguous and in order: `offset` is meaningless against an unstable sort,
    // and a duplicated or skipped atom would join onto the wrong row.
    expect(result.rows.map((r) => r.entityId)).toEqual(
      Array.from({ length: 450 }, (_, i) => `e${i}`),
    );
  });

  it("makes exactly one request for a workspace under one page", async () => {
    get.mockImplementation(serverWith(158));

    const result = await fetchViaHook();

    expect(get).toHaveBeenCalledTimes(1);
    expect(result.rows).toHaveLength(158);
  });

  it("reports truncation when it cannot reach the reported total", async () => {
    // A server that lies about `total` stands in for the 10k bound: it claims
    // more atoms than it will ever hand over.
    get.mockImplementation(serverWith(150, { total: 9_000 }));

    const result = await fetchViaHook();

    expect(result.rows.length).toBeLessThan(9_000);
    expect(result.truncated).toBe(true);
  });

  it("keeps the server's own truncation flag when it is already set", async () => {
    get.mockImplementation(serverWith(20, { truncated: true, total: 20 }));

    const result = await fetchViaHook();

    expect(result.truncated).toBe(true);
  });
});
