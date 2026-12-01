import React from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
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
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { useDeleteAlwaysOnRule } from "./always-on-rules";
import { useArchiveConvention, useUpdateConvention } from "./conventions";
import { useWorkspaceStore } from "../../stores/workspaces";

const WORKSPACE_ID = "ws_test";

let queryClient: QueryClient;
let invalidated: string[];

function mount<T>(hook: () => T) {
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(hook, { wrapper });
}

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  invalidated = [];
  const real = queryClient.invalidateQueries.bind(queryClient);
  vi.spyOn(queryClient, "invalidateQueries").mockImplementation((filters) => {
    invalidated.push(String((filters?.queryKey as unknown[])?.[0]));
    return real(filters);
  });
  useWorkspaceStore.setState({
    activeWorkspace: { id: WORKSPACE_ID } as never,
  });
});

afterEach(() => {
  cleanup();
  useWorkspaceStore.setState({ activeWorkspace: null });
});

describe("a rule's two lists are refreshed together", () => {
  it("archiving a convention refreshes the always-on list", async () => {
    const { result } = mount(() => useArchiveConvention());
    result.current.mutate("cnv_1");

    await waitFor(() => expect(invalidated).toContain("conventions"));
    expect(invalidated).toContain("always-on-rules");
  });

  it("editing a convention refreshes the always-on list", async () => {
    const { result } = mount(() => useUpdateConvention());
    result.current.mutate({ conventionId: "cnv_1", data: { body: "new" } });

    await waitFor(() => expect(invalidated).toContain("conventions"));
    expect(invalidated).toContain("always-on-rules");
  });

  it("removing an always-on rule refreshes the convention list", async () => {
    const { result } = mount(() => useDeleteAlwaysOnRule());
    result.current.mutate("cnv_1");

    await waitFor(() => expect(invalidated).toContain("always-on-rules"));
    expect(invalidated).toContain("conventions");
  });
});
