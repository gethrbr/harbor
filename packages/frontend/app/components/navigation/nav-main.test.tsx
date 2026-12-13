import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const items = [
  {
    id: "a",
    text: "Use pnpm",
    source: { kind: "claude-md", path: "/shop-api/CLAUDE.md", line: 1 },
    loadedBy: ["claude", "codex"],
    repoId: "shop-api",
  },
  {
    id: "b",
    text: "Tests run on vitest",
    source: { kind: "claude-md", path: "/web/CLAUDE.md", line: 1 },
    loadedBy: ["claude"],
    repoId: "web",
  },
];

vi.mock("@/components/km/api", () => ({
  useKnowledgeItems: () => ({ data: items }),
  useFindings: () => ({
    data: [
      { id: "f1", status: "open" },
      { id: "f2", status: "open" },
    ],
  }),
  useSkills: () => ({ data: [] }),
}));
// Two Spaces: the Spaces row counts them.
vi.mock("@/lib/api/knowledge-tree", () => ({
  useKnowledgeTree: () => ({
    data: { spaces: [{ id: "p-general" }, { id: "p-side" }] },
  }),
}));
const firstLook = vi.hoisted(() => ({ seen: true }));
vi.mock("@/components/km/first-look-seen", () => ({
  useFirstLookSeen: (pick: (s: { seen: boolean }) => boolean) =>
    pick({ seen: firstLook.seen }),
}));
// Its states (app or browser) are tested in `km/connect-project.test.tsx`.
vi.mock("@/components/km/connect-project", () => ({
  AddProjectIconButton: () => <button type="button">Add a project</button>,
}));
vi.mock("@/components/ui/sidebar", () => ({
  SidebarGroup: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarGroupLabel: ({ children }: { children: React.ReactNode }) => children,
  SidebarMenu: ({
    children,
    id,
    "aria-label": label,
  }: {
    children: React.ReactNode;
    id?: string;
    "aria-label"?: string;
  }) => (
    <ul id={id} aria-label={label}>
      {children}
    </ul>
  ),
  SidebarMenuItem: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => <li className={className}>{children}</li>,
  SidebarMenuButton: ({
    children,
  }: {
    children: React.ReactElement;
    asChild?: boolean;
  }) => children,
  useSidebarOptional: () => null,
}));

import { NavMain } from "./nav-main";

/** Where the router is now, so a test can see the picker's `?project=`. */
function Where(): React.ReactElement {
  const { pathname, search } = useLocation();
  return <output aria-label="where">{`${pathname}${search}`}</output>;
}

function renderAt(entry: string): void {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <NavMain />
      <Where />
    </MemoryRouter>,
  );
}

/** A row's name: its text without hidden marks or its count. */
function nameOf(link: HTMLElement): string {
  const copy = link.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("[aria-hidden]").forEach((node) => node.remove());
  return copy.textContent?.replace(/\d+$/, "") ?? "";
}

function rows(): string[] {
  return screen.getAllByRole("link").map(nameOf);
}

function lit(): string[] {
  return screen
    .getAllByRole("link")
    .filter((a) => a.getAttribute("aria-current") === "page")
    .map(nameOf);
}

/** Radix opens a DropdownMenu on pointerdown, not click. */
function openPicker(): void {
  fireEvent.pointerDown(
    screen.getByRole("button", { name: /Pick a project/ }),
    {
      button: 0,
      ctrlKey: false,
    },
  );
}

describe("NavMain", () => {
  beforeEach(() => {
    firstLook.seen = true;
  });

  it("lists five rows: Home, Threads, To fix, Memory and Projects", () => {
    renderAt("/fix");
    expect(rows()).toEqual(["Home", "Threads", "To fix", "Memory", "Projects"]);
    expect(
      screen.getAllByRole("link").map((a) => a.getAttribute("href")),
    ).toEqual([
      "/home",
      "/threads",
      "/fix",
      "/knowledge?type=learnings",
      "/projects",
    ]);
    // No old page names as rows: they are tabs of Memory and Projects now.
    for (const gone of [
      "Knowledge",
      "Learnings",
      "Rules files",
      "Agent memory",
      "Spaces",
      "Changes",
      "Handoffs",
      "Graph",
    ]) {
      expect(screen.queryByRole("link", { name: gone })).toBeNull();
    }
    // To fix carries the open count quietly: the bare number, no red pill.
    const toFix = screen.getByRole("link", { name: /^To fix/ });
    expect(within(toFix).getByTitle("2 need you")).toHaveClass(
      "text-text-tertiary",
    );
    expect(within(toFix).getByTitle("2 need you")).not.toHaveClass(
      "bg-badge-alert",
    );
    // A "+" beside the picker adds a project by hand.
    expect(screen.getByRole("button", { name: "Add a project" })).toBeTruthy();
    expect(screen.queryByText(/more/i)).toBeNull();
  });

  it("shows First look until it has been seen", () => {
    firstLook.seen = false;
    renderAt("/fix");
    expect(
      screen.getByRole("link", { name: "First look" }).getAttribute("href"),
    ).toBe("/first-open");
  });

  it("the project picker lists the projects and sets ?project= where you are", () => {
    renderAt("/knowledge?type=notes&item=a");
    expect(
      screen.getByRole("button", { name: /Pick a project/ }).textContent,
    ).toContain("All projects");
    openPicker();
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["All projects", "shop-api", "web"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "web" }));
    // The page stays; an open item closes.
    expect(screen.getByLabelText("where").textContent).toBe(
      "/knowledge?type=notes&project=web",
    );
    expect(
      screen.getByRole("button", { name: /Pick a project/ }).textContent,
    ).toContain("web");
  });

  it("the picker's All projects drops ?project=", () => {
    renderAt("/fix?project=web");
    openPicker();
    fireEvent.click(screen.getByRole("menuitem", { name: "All projects" }));
    expect(screen.getByLabelText("where").textContent).toBe("/fix");
  });

  it.each([
    ["/fix", "To fix"],
    ["/knowledge", "Memory"],
    ["/knowledge?type=rules", "Memory"],
    ["/knowledge?type=learnings", "Memory"],
    ["/knowledge?type=harbor", "Memory"],
    ["/knowledge?view=graph", "Memory"],
    ["/review", "Memory"],
    ["/library", "Memory"],
    ["/library?edit=r1", "Memory"],
    ["/knowledge/how-tos/how-1", "Memory"],
    ["/library/graph", "Memory"],
    ["/knowledge?type=notes", "Memory"],
    ["/knowledge?type=skills", "Memory"],
    ["/skills", "Memory"],
    ["/tools", "Memory"],
    ["/blocked", "Memory"],
    ["/changes", "Memory"],
    ["/handoffs", "Memory"],
    ["/projects", "Projects"],
    ["/spaces", "Projects"],
    ["/coverage", "Projects"],
    ["/threads", "Threads"],
  ])("at %s lights only %s", (entry, row) => {
    renderAt(entry);
    expect(lit()).toEqual([row]);
  });
});
