import React from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.fn(async () => ({ data: { success: true } }));
const del = vi.fn(async () => ({ data: { success: true } }));
vi.mock("./axios", () => ({
  default: {
    get: vi.fn(),
    post: (...a: unknown[]) => post(...(a as [])),
    delete: (...a: unknown[]) => del(...(a as [])),
  },
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import {
  type UnansweredGroup,
  type UnansweredQuestions,
  useDismissUnansweredQuestion,
} from "./unanswered-questions";
import { useWorkspaceStore } from "../../stores/workspaces";

const WORKSPACE_ID = "ws_test";
const QUERY_KEY = ["unanswered-questions", WORKSPACE_ID];

const group = (key: string, terms: string[]): UnansweredGroup => ({
  key,
  terms,
  asks: 9,
  sessions: 9,
  lastAskedAt: "2026-10-27T10:00:00Z",
});
const CLIPBOARD = group("clipboard copy my", ["copy", "my", "clipboard"]);
const REPLY = group("ok reply single word", ["reply", "single", "word", "ok"]);

const listed = (): UnansweredQuestions => ({
  groups: [CLIPBOARD, REPLY],
  emptyRecalls: 33,
  truncated: false,
  groupsFound: 2,
  windowDays: 30,
  floors: { asks: 3, sessions: 2, terms: 3 },
});

interface ToastOptions {
  duration?: number;
  action?: { label: string; onClick: () => void };
}

let queryClient: QueryClient;

function mount() {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(() => useDismissUnansweredQuestion(), { wrapper });
}

const cached = () => queryClient.getQueryData<UnansweredQuestions>(QUERY_KEY);

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(QUERY_KEY, listed());
  useWorkspaceStore.setState({
    activeWorkspace: { id: WORKSPACE_ID } as never,
  });
});

afterEach(() => cleanup());

describe("dismissing a gap", () => {
  it("drops the row from the cache at once, without refetching", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = mount();

    await act(async () => {
      await result.current.mutateAsync(CLIPBOARD);
    });

    expect(post).toHaveBeenCalledWith(
      `/workspaces/${WORKSPACE_ID}/context/unanswered/dismissals`,
      { key: "clipboard copy my" },
    );
    expect(cached()?.groups.map((g) => g.key)).toEqual([REPLY.key]);
    expect(cached()?.groupsFound).toBe(1);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("puts the row back when the dismiss fails", async () => {
    post.mockRejectedValueOnce(new Error("offline"));
    const { result } = mount();

    await act(async () => {
      await result.current.mutateAsync(CLIPBOARD).catch(() => undefined);
    });

    expect(cached()?.groups.map((g) => g.key)).toEqual([
      CLIPBOARD.key,
      REPLY.key,
    ]);
    expect(toast).not.toHaveBeenCalled();
  });

  it("offers Undo for the app's 10 s undo window, not the 4 s default", async () => {
    const { result } = mount();

    await act(async () => {
      await result.current.mutateAsync(CLIPBOARD);
    });

    expect(toast).toHaveBeenCalledTimes(1);
    const [text, options] = vi.mocked(toast).mock.calls[0] as unknown as [
      string,
      ToastOptions,
    ];
    expect(text).toBe("Not suggested again");
    expect(options.duration).toBe(10_000);
    expect(options.action?.label).toBe("Undo");
  });

  it("Undo deletes the dismissal by its key, then refetches the list", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync(CLIPBOARD);
    });
    const [, options] = vi.mocked(toast).mock.calls[0] as unknown as [
      string,
      ToastOptions,
    ];

    act(() => options.action?.onClick());

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEY }),
    );
    expect(del).toHaveBeenCalledWith(
      `/workspaces/${WORKSPACE_ID}/context/unanswered/dismissals`,
      { params: { key: "clipboard copy my" } },
    );
  });
});
