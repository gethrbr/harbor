import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import contextStrings from "@/lib/i18n/locales/en/context.json";
import type { Space } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

import {
  isMultiScopeComplete,
  MultiScopePicker,
  type MultiScopeValue,
} from "./multi-scope-picker";
import {
  isScopePickerValueComplete,
  ScopePicker,
  type ScopePickerValue,
} from "./scope-picker";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      key
        .split(".")
        .reduce<unknown>(
          (node, part) => (node as Record<string, unknown>)?.[part],
          contextStrings,
        ) ?? key,
  }),
}));

vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children: React.ReactNode;
  }) => (
    <select value={value} onChange={(e) => onValueChange(e.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  SelectValue: ({ placeholder }: { placeholder?: string }) => (
    <option value="">{placeholder ?? ""}</option>
  ),
  SelectItem: ({
    value,
    children,
  }: {
    value: string;
    children: React.ReactNode;
  }) => <option value={value}>{children}</option>,
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  PopoverContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const SPACES = [
  {
    id: "p_core",
    name: "Core",
    workspaceId: "w1",
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  {
    id: "p_growth",
    name: "Growth",
    workspaceId: "w1",
    createdAt: new Date(),
    updatedAt: new Date(),
  },
] as unknown as Space[];

beforeEach(() => {
  useWorkspaceStore.setState({
    activeWorkspace: {
      id: "w1",
      name: "Acme",
      spaces: SPACES,
    } as never,
  });
});

afterEach(() => {
  vi.clearAllMocks();
  useWorkspaceStore.setState({ activeWorkspace: null });
});

const levelOptions = (): string[] =>
  Array.from(
    screen.getAllByRole("combobox")[0].querySelectorAll("option"),
  ).flatMap((o) => (o.textContent ? [o.textContent] : []));

const PROJECT_SCOPE: ScopePickerValue = {
  scopeLevel: "PROJECT",
  spaceId: "p_core",
};

const WORKSPACE_SCOPE: ScopePickerValue = {
  scopeLevel: "WORKSPACE",
  spaceId: null,
};

function renderPicker(value: ScopePickerValue, onChange = vi.fn()) {
  render(<ScopePicker value={value} onChange={onChange} />);
  return onChange;
}

describe("ScopePicker", () => {
  it("offers exactly Workspace and Space", () => {
    renderPicker(WORKSPACE_SCOPE);
    expect(levelOptions()).toEqual(["Workspace", "Space"]);
  });

  it("shows only the level select at WORKSPACE", () => {
    renderPicker(WORKSPACE_SCOPE);
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
  });

  it("adds the space select at PROJECT, listing the workspace's spaces", () => {
    renderPicker(PROJECT_SCOPE);
    expect(screen.getAllByRole("combobox")).toHaveLength(2);
    expect(screen.getByRole("option", { name: "Core" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Growth" })).toBeInTheDocument();
  });

  it("clears the spaceId when widened to Workspace: a stale id must never ride up the ladder", () => {
    const onChange = renderPicker(PROJECT_SCOPE);

    fireEvent.change(screen.getAllByRole("combobox")[0], {
      target: { value: "WORKSPACE" },
    });

    expect(onChange).toHaveBeenCalledWith({
      scopeLevel: "WORKSPACE",
      spaceId: null,
    });
  });

  it("keeps the spaceId when narrowed back to Space", () => {
    const onChange = renderPicker({
      scopeLevel: "WORKSPACE",
      spaceId: "p_core",
    });

    fireEvent.change(screen.getAllByRole("combobox")[0], {
      target: { value: "PROJECT" },
    });

    expect(onChange).toHaveBeenCalledWith({
      scopeLevel: "PROJECT",
      spaceId: "p_core",
    });
  });

  // The connector passes ["PROJECT"], because a repo's atoms must never be
  // workspace-wide. With two rungs that leaves exactly one option.
  it("honours a restricted level list", () => {
    render(
      <ScopePicker
        value={PROJECT_SCOPE}
        onChange={vi.fn()}
        levels={["PROJECT"]}
      />,
    );
    expect(levelOptions()).toEqual(["Space"]);
  });

  it("calls a PROJECT scope complete only once it names a space", () => {
    expect(isScopePickerValueComplete(WORKSPACE_SCOPE)).toBe(true);
    expect(isScopePickerValueComplete(PROJECT_SCOPE)).toBe(true);
    expect(
      isScopePickerValueComplete({ scopeLevel: "PROJECT", spaceId: null }),
    ).toBe(false);
  });
});

function renderMultiPicker(value: MultiScopeValue, onChange = vi.fn()) {
  render(<MultiScopePicker value={value} onChange={onChange} />);
  return onChange;
}

describe("MultiScopePicker", () => {
  it("offers exactly Workspace and Space", () => {
    renderMultiPicker({ scopeLevel: "WORKSPACE", spaceIds: [] });
    expect(levelOptions()).toEqual(["Workspace", "Space"]);
  });

  it("lists every space as a target at PROJECT", () => {
    renderMultiPicker({ scopeLevel: "PROJECT", spaceIds: [] });
    expect(screen.getByText("Core")).toBeInTheDocument();
    expect(screen.getByText("Growth")).toBeInTheDocument();
  });

  it("names each selected target and lets it be removed", () => {
    const onChange = renderMultiPicker({
      scopeLevel: "PROJECT",
      spaceIds: ["p_core"],
    });

    const trigger = screen.getByRole("button", { name: "Space: Core" });
    expect(trigger.textContent).toBe("Core");
    expect(screen.queryByText(/selected/)).toBeNull();
    expect(screen.queryByLabelText("Remove Core")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Core" }));
    expect(onChange).toHaveBeenCalledWith({
      scopeLevel: "PROJECT",
      spaceIds: [],
    });
  });

  it("names two Spaces, then counts the rest", () => {
    useWorkspaceStore.setState({
      activeWorkspace: {
        id: "w1",
        name: "Acme",
        spaces: [...SPACES, { ...SPACES[0], id: "p_ops", name: "Ops" }],
      } as never,
    });
    renderMultiPicker({
      scopeLevel: "PROJECT",
      spaceIds: ["p_core", "p_growth", "p_ops"],
    });

    const trigger = screen.getByRole("button", {
      name: "Space: Core, Growth, Ops",
    });
    expect(trigger.textContent).toBe("Core, Growth+1");
  });

  it("clears every target when widened to Workspace", () => {
    const onChange = renderMultiPicker({
      scopeLevel: "PROJECT",
      spaceIds: ["p_core", "p_growth"],
    });

    fireEvent.change(screen.getAllByRole("combobox")[0], {
      target: { value: "WORKSPACE" },
    });

    expect(onChange).toHaveBeenCalledWith({
      scopeLevel: "WORKSPACE",
      spaceIds: [],
    });
  });

  it("calls a PROJECT scope complete only once it names at least one space", () => {
    expect(
      isMultiScopeComplete({ scopeLevel: "WORKSPACE", spaceIds: [] }),
    ).toBe(true);
    expect(isMultiScopeComplete({ scopeLevel: "PROJECT", spaceIds: [] })).toBe(
      false,
    );
    expect(
      isMultiScopeComplete({ scopeLevel: "PROJECT", spaceIds: ["p_core"] }),
    ).toBe(true);
  });
});
