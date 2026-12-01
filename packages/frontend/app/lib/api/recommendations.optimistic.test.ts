import React from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  useApproveRecommendation,
  useBulkDismissRecommendations,
  type Recommendation,
} from "./recommendations";
import { useWorkspaceStore } from "../../stores/workspaces";

const post = vi.fn();
vi.mock("./axios", () => ({
  default: { post: (...args: unknown[]) => post(...args) },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const WORKSPACE_ID = "ws_test";
// The proposals list is keyed by its FILTERS as well as the workspace, and
// `/review` alone mounts more than one. Seeding a filtered key is what proves
// the helper sweeps `getQueriesData` rather than one hard-coded key.
const LIST_KEY = ["recommendations", WORKSPACE_ID, { status: "PENDING" }];
const COUNT_KEY = ["recommendation-count", WORKSPACE_ID];

const rec = (id: string): Recommendation =>
  ({ id, type: "FACT", status: "PENDING" }) as unknown as Recommendation;

let queryClient: QueryClient;

function mount<T>(hook: () => T) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(LIST_KEY, [rec("rec_a"), rec("rec_b")]);
  queryClient.setQueryData(COUNT_KEY, 2);
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(hook, { wrapper });
}

const listIds = (): string[] =>
  (queryClient.getQueryData<Recommendation[]>(LIST_KEY) ?? []).map((r) => r.id);
const count = (): number | undefined =>
  queryClient.getQueryData<number>(COUNT_KEY);

beforeEach(() => {
  vi.clearAllMocks();
  useWorkspaceStore.setState({
    activeWorkspace: { id: WORKSPACE_ID } as never,
  });
});

afterEach(() => {
  cleanup();
  useWorkspaceStore.setState({ activeWorkspace: null });
});

describe("approving a proposal", () => {
  it("drops the row and decrements the badge WHILE the request is in flight", async () => {
    let release: (value: unknown) => void = () => {};
    post.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const { result } = mount(() => useApproveRecommendation());

    let settled: Promise<unknown>;
    await act(async () => {
      settled = result.current.mutateAsync({ recommendationId: "rec_a" });
      // Let `onMutate` run; the POST is still unresolved.
      await Promise.resolve();
    });

    expect(listIds()).toEqual(["rec_b"]);
    expect(count()).toBe(1);

    await act(async () => {
      release({
        data: { data: { recommendationId: "rec_a", factId: "mem_1" } },
      });
      await settled;
    });
  });

  it("puts the row back when the write fails", async () => {
    let reject: (reason: unknown) => void = () => {};
    post.mockReturnValue(
      new Promise((_resolve, r) => {
        reject = r;
      }),
    );

    const { result } = mount(() => useApproveRecommendation());

    let settled: Promise<unknown>;
    await act(async () => {
      settled = result.current
        .mutateAsync({ recommendationId: "rec_a" })
        .catch(() => {});
      await Promise.resolve();
    });
    expect(listIds()).toEqual(["rec_b"]);

    await act(async () => {
      reject(new Error("500"));
      await settled;
    });

    expect(listIds()).toEqual(["rec_a", "rec_b"]);
    expect(count()).toBe(2);
  });

  it("puts back only its own row, and refreshes after a failure", async () => {
    const rejects: Array<(reason: unknown) => void> = [];
    const resolves: Array<(value: unknown) => void> = [];
    post.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          resolves.push(resolve);
          rejects.push(reject);
        }),
    );

    const first = mount(() => useApproveRecommendation());
    const second = renderHook(() => useApproveRecommendation(), {
      wrapper: ({ children }: { children: React.ReactNode }) =>
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          children,
        ),
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    let failed: Promise<unknown>;
    let landed: Promise<unknown>;
    await act(async () => {
      failed = first.result.current
        .mutateAsync({ recommendationId: "rec_a" })
        .catch(() => {});
      landed = second.result.current.mutateAsync({ recommendationId: "rec_b" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listIds()).toEqual([]);
    expect(count()).toBe(0);

    await act(async () => {
      rejects[0](new Error("500"));
      await failed;
    });

    // rec_b's approve is still standing, so rec_b stays gone.
    expect(listIds()).toEqual(["rec_a"]);
    expect(count()).toBe(1);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["recommendations", WORKSPACE_ID],
    });

    await act(async () => {
      resolves[1]({
        data: { data: { recommendationId: "rec_b", factId: "mem_2" } },
      });
      await landed;
    });
  });

  it("refreshes only the family the server says it minted", async () => {
    post.mockResolvedValue({
      data: { data: { recommendationId: "rec_a", factId: "mem_1" } },
    });
    const invalidate = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    const { result } = mount(() => useApproveRecommendation());

    await act(async () => {
      await result.current.mutateAsync({ recommendationId: "rec_a" });
    });

    const keys = invalidate.mock.calls.map(
      (call) => (call[0]?.queryKey as string[])?.[0],
    );
    // The queue and the badge always; memories because that is what was minted.
    expect(new Set(keys)).toEqual(
      new Set([
        "recommendations",
        "recommendation-count",
        "facts",
        "fact-stats",
      ]),
    );
    for (const stale of ["conventions", "convention-stats"]) {
      expect(keys).not.toContain(stale);
    }
    invalidate.mockRestore();
  });
});

describe("dismissing proposals", () => {
  it("drops every id in the batch at once", async () => {
    post.mockResolvedValue({ data: { data: {} } });
    const { result } = mount(() => useBulkDismissRecommendations());

    await act(async () => {
      await result.current.mutateAsync(["rec_a", "rec_b"]);
    });

    expect(listIds()).toEqual([]);
    expect(count()).toBe(0);
  });

  it("never drives the badge below zero", async () => {
    post.mockResolvedValue({ data: { data: {} } });
    const { result } = mount(() => useBulkDismissRecommendations());
    queryClient.setQueryData(COUNT_KEY, 1);

    await act(async () => {
      await result.current.mutateAsync(["rec_a", "rec_b"]);
    });

    expect(count()).toBe(0);
  });
});
