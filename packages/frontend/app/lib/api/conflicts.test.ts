import React from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  useResolveConflict,
  type ConflictResolveResult,
  type RoutedConflict,
} from "./conflicts";
import { useWorkspaceStore } from "../../stores/workspaces";

// The mutation calls `api.post`; the module also owns interceptors we don't want
// running in a unit test, so replace it wholesale with a controllable stub.
const post = vi.fn();
vi.mock("./axios", () => ({
  default: { post: (...args: unknown[]) => post(...args) },
}));

// Toasts are the observable side-effect under test.
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
  }),
}));

const WORKSPACE_ID = "ws_test";
const KEY = ["conflicts", WORKSPACE_ID, "routed"] as const;

function routedConflict(id: string): RoutedConflict {
  return {
    id,
    detectedAt: new Date().toISOString(),
    scopeLevel: "WORKSPACE",
    spaceId: null,
    reportingSessions: null,
    decidedBy: "LADDER_AUTHORITY",
    substantiveVerdict: "CHALLENGER_WINS",
    label: "CONTRADICTS",
    detectorScore: 0.9,
    incumbent: {
      id: `inc_${id}`,
      body: "Refunds are issued to store credit.",
      category: "WORKFLOW",
      ownerId: null,
      source: "MANUAL",
      createdAt: new Date().toISOString(),
    },
    challenger: {
      kind: "PROPOSAL",
      recommendationId: `rec_${id}`,
      body: "Refunds go back to the original card.",
      category: "WORKFLOW",
      sourceType: "PR_REVIEW",
      provenance: null,
      createdAt: new Date().toISOString(),
    },
  };
}

function axiosError(status: number): Error & {
  response: { status: number };
} {
  return Object.assign(new Error(`HTTP ${status}`), {
    response: { status },
  });
}

let queryClient: QueryClient;

function renderResolve(seed: RoutedConflict[] = []) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData<RoutedConflict[]>(KEY, seed);
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(() => useResolveConflict(), { wrapper });
}

const currentQueue = (): RoutedConflict[] =>
  queryClient.getQueryData<RoutedConflict[]>(KEY) ?? [];

beforeEach(() => {
  vi.clearAllMocks();
  useWorkspaceStore.setState({
    activeWorkspace: { id: WORKSPACE_ID } as never,
  });
});

afterEach(() => {
  // Unmount the hook BEFORE clearing the store: the hook subscribes to the
  // workspace store, so resetting it while still mounted would re-render outside
  // act() (a spurious "not wrapped in act" warning). cleanup() is idempotent with
  // the global afterEach in vitest.setup.ts.
  cleanup();
  useWorkspaceStore.setState({ activeWorkspace: null });
});

describe("useResolveConflict", () => {
  it("toasts the honest KEEP_BOTH copy (not conflicting: both kept), never the misleading 'promoted' copy", async () => {
    post.mockResolvedValue({
      data: {
        data: {
          conflictId: "c1",
          resolution: "KEEP_BOTH",
        } satisfies ConflictResolveResult,
      },
    });
    const { result } = renderResolve([routedConflict("c1")]);

    await act(async () => {
      await result.current.mutateAsync({
        conflictId: "c1",
        action: "KEEP_BOTH",
      });
    });

    expect(toast.success).toHaveBeenCalledWith(
      "Marked as not conflicting. Both rules stay.",
    );
    // The prior misleading copy must never fire.
    expect(toast.success).not.toHaveBeenCalledWith(
      expect.stringMatching(/promoted/i),
    );
  });

  it("toasts the archived-the-old-one copy for KEEP_CHALLENGER", async () => {
    post.mockResolvedValue({
      data: {
        data: { conflictId: "c1", resolution: "KEEP_CHALLENGER" },
      },
    });
    const { result } = renderResolve([routedConflict("c1")]);

    await act(async () => {
      await result.current.mutateAsync({
        conflictId: "c1",
        action: "KEEP_CHALLENGER",
      });
    });

    expect(toast.success).toHaveBeenCalledWith(
      "Kept the new rule and archived the old one",
    );
  });

  it("toasts the 'kept the current rule' copy for KEEP_INCUMBENT", async () => {
    post.mockResolvedValue({
      data: {
        data: { conflictId: "c1", resolution: "KEEP_INCUMBENT" },
      },
    });
    const { result } = renderResolve([routedConflict("c1")]);

    await act(async () => {
      await result.current.mutateAsync({
        conflictId: "c1",
        action: "KEEP_INCUMBENT",
      });
    });

    expect(toast.success).toHaveBeenCalledWith("Kept the current rule");
  });

  it("toasts the idempotent 'Already resolved' copy on a replayed resolve", async () => {
    post.mockResolvedValue({
      data: {
        data: {
          conflictId: "c1",
          resolution: "KEEP_CHALLENGER",
          idempotent: true,
        },
      },
    });
    const { result } = renderResolve([routedConflict("c1")]);

    await act(async () => {
      await result.current.mutateAsync({
        conflictId: "c1",
        action: "KEEP_CHALLENGER",
      });
    });

    expect(toast.success).toHaveBeenCalledWith("Already resolved");
    // The action-specific copy must not also fire on an idempotent replay.
    expect(toast.success).not.toHaveBeenCalledWith(
      "Kept the new rule and archived the old one",
    );
  });

  it("optimistically drops the resolved card from the routed queue on mutate", async () => {
    // Hold the request open so we can observe the queue mid-flight.
    let release: (value: {
      data: { data: ConflictResolveResult };
    }) => void = () => {};
    post.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const { result } = renderResolve([
      routedConflict("c1"),
      routedConflict("c2"),
    ]);

    act(() => {
      result.current.mutate({ conflictId: "c1", action: "KEEP_CHALLENGER" });
    });

    // c1 is gone immediately; c2 remains.
    await waitFor(() =>
      expect(currentQueue().map((c) => c.id)).toEqual(["c2"]),
    );

    await act(async () => {
      release({
        data: { data: { conflictId: "c1", resolution: "KEEP_CHALLENGER" } },
      });
    });
  });

  it("restores the optimistically-removed card on a transient (non-404) error", async () => {
    post.mockRejectedValue(axiosError(409));
    const { result } = renderResolve([
      routedConflict("c1"),
      routedConflict("c2"),
    ]);

    await act(async () => {
      await result.current
        .mutateAsync({ conflictId: "c1", action: "KEEP_CHALLENGER" })
        .catch(() => {});
    });

    // Rolled back: both cards present again (order preserved from the snapshot).
    expect(currentQueue().map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(toast.message).toHaveBeenCalledWith(
      "This conflict was already resolved",
    );
  });

  it("leaves the card removed on a genuine 404 (it is already gone)", async () => {
    post.mockRejectedValue(axiosError(404));
    const { result } = renderResolve([
      routedConflict("c1"),
      routedConflict("c2"),
    ]);

    await act(async () => {
      await result.current
        .mutateAsync({ conflictId: "c1", action: "KEEP_CHALLENGER" })
        .catch(() => {});
    });

    expect(currentQueue().map((c) => c.id)).toEqual(["c2"]);
    expect(toast.message).toHaveBeenCalledWith(
      "This conflict no longer exists",
    );
  });

  it("surfaces a permission error on a 403 and restores the card", async () => {
    post.mockRejectedValue(axiosError(403));
    const { result } = renderResolve([routedConflict("c1")]);

    await act(async () => {
      await result.current
        .mutateAsync({ conflictId: "c1", action: "KEEP_CHALLENGER" })
        .catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith(
      "You don't have permission to resolve this conflict",
      expect.objectContaining({ duration: 8000 }),
    );
    expect(currentQueue().map((c) => c.id)).toEqual(["c1"]);
  });
});
