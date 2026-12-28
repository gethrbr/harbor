// The sidebar's project picker (blank-user 10-job test, 2026-12-07): the pick
// stays across the header bar's tabs, the page's count follows it, the Tools
// page shows the picked project, and New rule starts "For" on it.
import { cloneElement } from "react";

import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useLocation, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppHeaderBar } from "@/components/navigation/app-header-bar";
import CostRoute from "@/routes/app/km/cost";
import KnowledgeRoute from "@/routes/app/km/knowledge";

import { KnowledgeManagerNav } from "./km-nav";
import { inPlace, kindOf, mergeRules } from "./manager";
import { KM_ONE } from "./paths";
import { usePickedProject } from "./picked-project";
import { useDecisions } from "./session-store";
import { fakeApi, fixtures, renderAt } from "./test-kit";

const hoisted = vi.hoisted(() => ({
  api: null as unknown,
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
    delete: (...args: Parameters<Api["delete"]>) => api().delete(...args),
  },
}));
vi.mock("sonner", () => ({ toast: hoisted.toast }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
// The header bar watches a scroll sentinel; jsdom does not scroll.
vi.mock("@/hooks/use-scroll-edge", () => ({
  useScrollEdge: () => () => {},
}));
HTMLCanvasElement.prototype.getContext = (() =>
  null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
vi.setConfig({ testTimeout: 15_000 });

// The real sidebar needs the shell's provider and storage; its rows are enough.
vi.mock("@/components/ui/sidebar", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    SidebarGroup: Pass,
    SidebarGroupLabel: Pass,
    SidebarMenu: Pass,
    SidebarMenuItem: Pass,
    SidebarMenuButton: ({
      children,
      asChild,
      isActive,
      ...props
    }: {
      children: React.ReactElement<Record<string, unknown>>;
      asChild?: boolean;
      isActive?: boolean;
    }) =>
      asChild ? (
        cloneElement(children, { ...props, "data-active": isActive })
      ) : (
        <button type="button">{children}</button>
      ),
    // The header bar's toggle, drawn while no sidebar provider is above it.
    SidebarTrigger: () => null,
    useSidebarOptional: () => null,
  };
});

/** Shows the address, so a test can read what a click left in it. */
function Address(): React.ReactElement {
  const { pathname, search } = useLocation();
  return <output aria-label="Address">{`${pathname}${search}`}</output>;
}

/** A control on the page that clears the project, as the Graph's legend does. */
function ShowEveryProject(): React.ReactElement {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <button type="button" onClick={() => void navigate(pathname)}>
      Show every project
    </button>
  );
}

const address = (): string =>
  screen.getByRole("status", { name: "Address" }).textContent ?? "";

/** The sidebar and the header bar beside one page, at `path`. */
function openWithNav(path: string, page: React.ReactElement): void {
  const screenOf = (
    <>
      <AppHeaderBar />
      <nav aria-label="Sidebar">
        <KnowledgeManagerNav />
      </nav>
      {page}
      <Address />
    </>
  );
  renderAt(path, [
    { path: "/knowledge", element: screenOf },
    { path: "/blocked", element: screenOf },
    { path: "/tools", element: screenOf },
    { path: "/fix", element: screenOf },
  ]);
}

const sidebar = (): HTMLElement =>
  screen.getByRole("navigation", { name: "Sidebar" });

/** Memory's pages, the tabs in the header bar. */
const memoryTabs = (): HTMLElement =>
  screen.getByRole("navigation", { name: "Memory pages" });

/** The sidebar has drawn its rows, the Memory row among them. */
async function loaded(): Promise<void> {
  await within(sidebar()).findByRole("link", { name: /^Memory/ });
}

/** The list's count on the Rules files page, beside its search: "12 rules". */
function pageRulesCount(): number {
  const count = document
    .querySelector('input[aria-label="Search rules"]')
    ?.closest("label")
    ?.parentElement?.querySelector(":scope > span.tabular-nums");
  const match = /^([\d,]+) rules$/.exec(count?.textContent ?? "");
  if (!match?.[1]) throw new Error(`no rules count: "${count?.textContent}"`);
  return Number(match[1].replace(/,/g, ""));
}

/** What Rules files lists in a place, by the same reckoning as the page. */
function rulesIn(project: string | null): number {
  const rules = mergeRules(fixtures.views("multi").items).rules.filter(
    (r) => kindOf(r.source.kind) === "files",
  );
  return project
    ? rules.filter((r) => inPlace(r, project)).length
    : rules.length;
}

beforeEach(() => {
  HTMLElement.prototype.hasPointerCapture = (): boolean => false;
  HTMLElement.prototype.setPointerCapture = (): void => {};
  HTMLElement.prototype.releasePointerCapture = (): void => {};
  HTMLElement.prototype.scrollIntoView = (): void => {};
  hoisted.api = fakeApi({ story: "multi" });
  usePickedProject.setState({ project: null });
  useDecisions.setState({ done: new Set(), last: null });
  vi.clearAllMocks();
});

describe("the project picker", () => {
  it("stays picked when you switch tabs", async () => {
    openWithNav("/knowledge?project=shop-api", <div />);
    await loaded();
    fireEvent.click(within(memoryTabs()).getByRole("link", { name: "Graph" }));
    await waitFor(() => expect(address()).toMatch(/view=graph/));
    expect(address()).toMatch(/project=shop-api/);
    expect(address()).toMatch(/^\/knowledge\?/);
    fireEvent.click(
      within(memoryTabs()).getByRole("link", { name: "Blocked commands" }),
    );
    await waitFor(() => expect(address()).toBe("/blocked?project=shop-api"));
    expect(
      within(sidebar()).getByRole("button", {
        name: "Showing shop-api. Pick a project",
      }),
    ).toBeInTheDocument();
  });

  it("goes back to All projects only when the picker says so", async () => {
    openWithNav("/knowledge?project=shop-api", <div />);
    await loaded();
    fireEvent.pointerDown(
      within(sidebar()).getByRole("button", { name: /^Showing shop-api/ }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "All projects" }),
    );
    await waitFor(() => expect(address()).toBe("/knowledge"));
    fireEvent.click(
      within(memoryTabs()).getByRole("link", { name: "Blocked commands" }),
    );
    await waitFor(() => expect(address()).toBe("/blocked"));
  });

  it("clicking the tab you are on keeps the pick", async () => {
    openWithNav("/knowledge?project=shop-api", <div />);
    await loaded();
    const vault = within(memoryTabs()).getByRole("link", {
      name: "Vault",
    });
    expect(vault).toHaveAttribute("aria-current", "page");
    expect(vault).toHaveAttribute("href", "/knowledge?project=shop-api");
    fireEvent.click(vault);
    await waitFor(() => expect(address()).toBe("/knowledge?project=shop-api"));
  });

  it("a control on the page that shows every project clears the pick", async () => {
    openWithNav("/knowledge?project=shop-api", <ShowEveryProject />);
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Show every project" }));
    await waitFor(() => expect(address()).toBe("/knowledge"));
    expect(usePickedProject.getState().project).toBeNull();
    fireEvent.click(
      within(memoryTabs()).getByRole("link", { name: "Blocked commands" }),
    );
    await waitFor(() => expect(address()).toBe("/blocked"));
  });

  it("Rules files counts its rules in the picked project", async () => {
    openWithNav("/knowledge?view=table", <KnowledgeRoute />);
    await waitFor(() => expect(pageRulesCount()).toBe(rulesIn(null)));
    cleanupAndOpen("/knowledge?view=table&project=shop-api");
    const picked = rulesIn("shop-api");
    expect(picked).toBeLessThan(rulesIn(null));
    await waitFor(() => expect(pageRulesCount()).toBe(picked));
  });

  it("the Tools page shows the picked project, not the busiest one", async () => {
    const get = vi.spyOn(api(), "get");
    openWithNav("/tools?project=docs", <CostRoute />);
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith(
        "/knowledge/cost",
        expect.objectContaining({
          params: expect.objectContaining({ repoId: "docs" }),
        }),
      ),
    );
    expect(get).not.toHaveBeenCalledWith(
      "/knowledge/cost",
      expect.objectContaining({
        params: expect.objectContaining({ repoId: "shop-web" }),
      }),
    );
  });

  it("New rule on Learnings starts For on the picked project", async () => {
    openWithNav(
      "/knowledge?view=table&type=learnings&project=shop-api",
      <KnowledgeRoute />,
    );
    const sheet = await openNewRule();
    expect(
      within(sheet).getByRole("combobox", { name: "For" }),
    ).toHaveTextContent("shop-api");
  });

  it("New rule starts For on Every project with All projects picked", async () => {
    openWithNav("/knowledge?view=table&type=learnings", <KnowledgeRoute />);
    const sheet = await openNewRule();
    expect(
      within(sheet).getByRole("combobox", { name: "For" }),
    ).toHaveTextContent("Every project");
  });
});

/** A fresh render of Rules files at another address, as a reload would give. */
function cleanupAndOpen(path: string): void {
  cleanup();
  openWithNav(path, <KnowledgeRoute />);
}

/** Opens New rule with its key, once the rules are on screen. */
async function openNewRule(): Promise<HTMLElement> {
  await waitFor(() => {
    if (!document.querySelector("section[data-knowledge-list]")) {
      throw new Error("the list has not loaded");
    }
  });
  return waitFor(() => {
    fireEvent.keyDown(document.body, { key: "n" });
    return screen.getByRole("complementary", {
      name: `New ${KM_ONE.instructions}`,
    });
  });
}
