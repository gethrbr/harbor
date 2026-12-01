import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

const live: { data: Workspace[] | undefined } = { data: undefined };
vi.mock("@/lib/api/workspaces", () => ({
  useWorkspaces: () => ({ data: live.data }),
}));
vi.mock("@/lib/workspace-pin", () => ({ pinWorkspaceId: vi.fn() }));

import { useLiveActiveWorkspace } from "./use-live-active-workspace";

const ws = (id: string): Workspace =>
  ({ id, spaces: [] }) as unknown as Workspace;

describe("useLiveActiveWorkspace", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ activeWorkspace: null, workspaces: [] });
    live.data = undefined;
  });

  it("moves off a workspace the server no longer lists", () => {
    useWorkspaceStore.setState({ activeWorkspace: ws("gone") });
    live.data = [ws("fresh")];
    renderHook(() => useLiveActiveWorkspace());
    expect(useWorkspaceStore.getState().activeWorkspace?.id).toBe("fresh");
  });

  it("keeps a workspace the server still lists", () => {
    useWorkspaceStore.setState({ activeWorkspace: ws("b") });
    live.data = [ws("a"), ws("b")];
    renderHook(() => useLiveActiveWorkspace());
    expect(useWorkspaceStore.getState().activeWorkspace?.id).toBe("b");
  });

  it("leaves the first pick to the layout", () => {
    live.data = [ws("a")];
    renderHook(() => useLiveActiveWorkspace());
    expect(useWorkspaceStore.getState().activeWorkspace).toBeNull();
  });
});
