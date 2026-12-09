// Settings holds Coding agents only. Spaces moved to the app's own sidebar
// (decided 2026-12-08); only the Space filters on the lists wait for a second
// Space (`spacesShown`).
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import { spacesShown } from "@/lib/spaces-shown";
import type { Space, Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

import { SettingsSidebar } from "./settings-sidebar";

function space(id: string): Space {
  return {
    id,
    name: id,
    workspaceId: "w",
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function workspaceWith(count: number): Workspace {
  return {
    id: "w",
    name: "Local",
    description: null,
    icon: null,
    spaces: Array.from({ length: count }, (_, i) => space(`space-${i}`)),
    people: [],
  };
}

beforeEach(() => {
  useWorkspaceStore.setState({ activeWorkspace: null });
});

describe("Spaces in Settings", () => {
  it("filters are shown only with two or more Spaces", () => {
    expect(spacesShown(undefined)).toBe(false);
    expect(spacesShown([])).toBe(false);
    expect(spacesShown([space("general")])).toBe(false);
    expect(spacesShown([space("general"), space("web")])).toBe(true);
  });

  it("has no Spaces row: Spaces is a page of the app's own sidebar", () => {
    useWorkspaceStore.setState({ activeWorkspace: workspaceWith(1) });
    render(
      <MemoryRouter>
        <SettingsSidebar />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole("link", { name: "Coding agents" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Spaces" })).toBeNull();
  });
});
