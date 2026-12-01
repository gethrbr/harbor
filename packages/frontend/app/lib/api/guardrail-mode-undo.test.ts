import React from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const patch = vi.fn(async (_url: string, body: { mode: string }) => ({
  data: { success: true, data: { id: "gr_1", mode: body.mode } },
}));
vi.mock("./axios", () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: (...a: unknown[]) => patch(...(a as [string, { mode: string }])),
    delete: vi.fn(),
  },
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { type Guardrail, useSetGuardrailMode } from "./guardrails";
import { useWorkspaceStore } from "../../stores/workspaces";

const WORKSPACE_ID = "ws_test";

let queryClient: QueryClient;

function mount<T>(hook: () => T) {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(hook, { wrapper });
}

interface ToastOptions {
  id?: string;
  action?: { label: string; onClick: () => void };
}

const lastSuccess = (): [string, ToastOptions] => {
  const calls = vi.mocked(toast.success).mock.calls;
  return calls[calls.length - 1] as unknown as [string, ToastOptions];
};

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  useWorkspaceStore.setState({
    activeWorkspace: { id: WORKSPACE_ID } as never,
  });
});

afterEach(cleanup);

describe("a guardrail mode change", () => {
  it("offers Undo, which puts the rule back on the mode it had", async () => {
    queryClient.setQueryData<Guardrail[]>(
      ["guardrails", WORKSPACE_ID],
      [{ id: "gr_1", mode: "BLOCK" } as Guardrail],
    );
    const { result } = mount(() => useSetGuardrailMode());

    act(() => result.current.mutate({ guardrailId: "gr_1", mode: "OBSERVE" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));

    const [text, options] = lastSuccess();
    expect(text).toMatch(/^Back to observing/);
    expect(options.id).toBe("guardrail-mode-gr_1");
    expect(options.action?.label).toBe("Undo");

    act(() => options.action?.onClick());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1]?.[0]).toContain("gr_1/mode");
    expect(patch.mock.calls[1]?.[1]).toEqual({ mode: "BLOCK" });

    // Its confirmation is a new toast (sonner closes the pressed one with its
    // id), and it offers no second Undo.
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    const [undone, undoneOptions] = lastSuccess();
    expect(undone).toMatch(/^Now blocking/);
    expect(undoneOptions.id).not.toBe("guardrail-mode-gr_1");
    expect(undoneOptions.action).toBeUndefined();
  });

  it("offers no Undo when the mode before the press is not known", async () => {
    const { result } = mount(() => useSetGuardrailMode());

    act(() => result.current.mutate({ guardrailId: "gr_1", mode: "HOLD" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));

    expect(lastSuccess()[1].action).toBeUndefined();
  });
});
