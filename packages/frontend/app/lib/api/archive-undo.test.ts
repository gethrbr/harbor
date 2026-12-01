import React from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const del = vi.fn(async () => ({ data: { success: true, data: {} } }));
const patch = vi.fn(async () => ({ data: { success: true, data: {} } }));
vi.mock("./axios", () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: (...a: unknown[]) => patch(...(a as [])),
    delete: (...a: unknown[]) => del(...(a as [])),
  },
  LONG_REQUEST_MS: 1,
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import {
  type ArchivedItem,
  kindsSentence,
  useArchiveUndo,
} from "./archive-undo";
import { type ContextQueueRow, useRetireQueueRow } from "./context-queues";
import { useWorkspaceStore } from "../../stores/workspaces";

const WORKSPACE_ID = "ws_test";

let queryClient: QueryClient;

function mount<T>(hook: () => T) {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(hook, { wrapper });
}

interface ToastOptions {
  action?: { label: string; onClick: () => void };
}

/** The one plain toast's text and options. */
const said = (): [string, ToastOptions] => {
  expect(toast).toHaveBeenCalledTimes(1);
  return vi.mocked(toast).mock.calls[0] as unknown as [string, ToastOptions];
};

const rule = (over: Partial<ArchivedItem> = {}): ArchivedItem => ({
  kind: "rule",
  id: "cv_1",
  status: "ACTIVE",
  lastReviewedAt: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  useWorkspaceStore.setState({
    activeWorkspace: { id: WORKSPACE_ID } as never,
  });
});

afterEach(() => cleanup());

describe("kindsSentence", () => {
  it("names one item by its kind", () => {
    expect(kindsSentence(["rule"], "archived")).toBe("Rule archived");
    expect(kindsSentence(["memory"], "activated")).toBe("Fact activated");
  });

  it("counts one kind by its plural, and a mix as items", () => {
    expect(kindsSentence(["rule", "rule", "rule"], "archived")).toBe(
      "3 rules archived",
    );
    expect(kindsSentence(["rule", "memory", "document"], "archived")).toBe(
      "3 items archived",
    );
  });
});

describe("useArchiveUndo", () => {
  it("says one toast for the whole gesture, with an Undo", () => {
    const { result } = mount(() => useArchiveUndo());

    result.current([rule(), rule({ id: "cv_2" }), rule({ kind: "memory" })]);

    const [text, options] = said();
    expect(text).toBe("3 items archived");
    expect(options.action?.label).toBe("Undo");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says nothing for an empty gesture", () => {
    const { result } = mount(() => useArchiveUndo());

    result.current([]);

    expect(toast).not.toHaveBeenCalled();
  });

  it("puts each item back as it was, through its own endpoint", async () => {
    const { result } = mount(() => useArchiveUndo());
    result.current([
      rule({ id: "cv_live", lastReviewedAt: "2026-09-01T00:00:00.000Z" }),
      rule({ id: "cv_draft", status: "DRAFT" }),
      rule({ kind: "memory", id: "tm_1" }),
      // Already archived before the click: counted, and left archived.
      rule({ id: "cv_was_archived", status: "ARCHIVED" }),
    ]);

    act(() => said()[1].action?.onClick());

    await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
    const calls = patch.mock.calls as unknown as [string, object][];
    expect(calls).toEqual(
      expect.arrayContaining([
        [
          `/workspaces/${WORKSPACE_ID}/context/conventions/cv_live`,
          { status: "ACTIVE", lastReviewedAt: "2026-09-01T00:00:00.000Z" },
        ],
        [
          `/workspaces/${WORKSPACE_ID}/context/conventions/cv_draft`,
          { status: "DRAFT", lastReviewedAt: null },
        ],
        [
          `/workspaces/${WORKSPACE_ID}/context/memories/tm_1`,
          { status: "ACTIVE", lastReviewedAt: null },
        ],
      ]),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("offers no Undo when a document is in the batch", () => {
    const { result } = mount(() => useArchiveUndo());

    result.current([rule(), rule({ kind: "document", id: "src_1" })]);

    const [text, options] = said();
    expect(text).toBe("2 items archived");
    expect(options.action).toBeUndefined();
  });

  it("says so when the Undo could not land", async () => {
    patch.mockRejectedValueOnce(new Error("500"));
    const { result } = mount(() => useArchiveUndo());
    result.current([rule()]);

    act(() => said()[1].action?.onClick());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Could not undo the archive. Activate it from Knowledge instead.",
        expect.objectContaining({ duration: 8000 }),
      ),
    );
  });
});

describe("the stale queues' Archive", () => {
  const queueRow = {
    id: "cv_stale",
    kind: "CONVENTION",
    lastReviewedAt: "2026-08-01T00:00:00.000Z",
  } as ContextQueueRow;

  it("says the archive's one toast, and its Undo puts the row back unreviewed", async () => {
    const { result } = mount(() => useRetireQueueRow());

    await act(() =>
      result.current.mutateAsync({ row: queueRow, args: undefined }),
    );

    expect(del).toHaveBeenCalledWith(
      `/workspaces/${WORKSPACE_ID}/context/conventions/cv_stale`,
    );
    const [text, options] = said();
    expect(text).toBe("Rule archived");
    expect(toast.success).not.toHaveBeenCalled();

    act(() => options.action?.onClick());

    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        `/workspaces/${WORKSPACE_ID}/context/conventions/cv_stale`,
        { status: "ACTIVE", lastReviewedAt: "2026-08-01T00:00:00.000Z" },
      ),
    );
  });
});
