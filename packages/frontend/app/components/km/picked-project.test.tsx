// The sidebar's project picker (blank-user 10-job test, 2026-12-07): the pick
// stays across tabs, the sidebar counts follow it, the Tools page shows the
// picked project, and New rule starts "For" on it.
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

/** The sidebar beside one page, at `path`. */
function openWithNav(path: string, page: React.ReactElement): void {
  const screenOf = (
    <>
      <nav aria-label="Sidebar">
        <KnowledgeManagerNav />
      </nav>
      {page}
      <Address />
    </>
  );
  renderAt(path, [
    { path: "/knowledge", element: screenOf },
    { path: "/tools", element: screenOf },
    { path: "/fix", element: screenOf },
  ]);
}

const sidebar = (): HTMLElement =>
  screen.getByRole("navigation", { name: "Sidebar" });

/** The Rules files row's count, as the sidebar shows it. */
async function rulesCount(): Promise<number> {
  const count = await within(sidebar()).findByLabelText(/^[\d,]+ rules$/);
  return Number((count.textContent ?? "").replace(/,/g, ""));
}

/** What Rules files lists in a place, by the same reckoning as the sidebar. */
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
    await rulesCount();
    fireEvent.click(
      within(sidebar()).getByRole("link", { name: /^Agent memory/ }),
    );
    await waitFor(() => expect(address()).toMatch(/project=shop-api/));
    expect(address()).toMatch(/^\/knowledge\?/);
    fireEvent.click(within(sidebar()).getByRole("link", { name: /^Tools/ }));
    await waitFor(() => expect(address()).toBe("/tools?project=shop-api"));
    expect(
      within(sidebar()).getByRole("button", {
        name: "Showing shop-api. Pick a project",
      }),
    ).toBeInTheDocument();
  });

  it("goes back to All projects only when the picker says so", async () => {
    openWithNav("/knowledge?project=shop-api", <div />);
    await rulesCount();
    fireEvent.pointerDown(
      within(sidebar()).getByRole("button", { name: /^Showing shop-api/ }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "All projects" }),
    );
    await waitFor(() => expect(address()).toBe("/knowledge"));
    fireEvent.click(within(sidebar()).getByRole("link", { name: /^Tools/ }));
    await waitFor(() => expect(address()).toBe("/tools"));
  });

  it("clicking the tab you are on keeps the pick", async () => {
    openWithNav("/knowledge?project=shop-api", <div />);
    await rulesCount();
    expect(
      within(sidebar()).getByRole("link", { name: /^Rules/ }),
    ).toHaveAttribute("href", "/knowledge?project=shop-api");
    fireEvent.click(within(sidebar()).getByRole("link", { name: /^Rules/ }));
    await waitFor(() => expect(address()).toBe("/knowledge?project=shop-api"));
  });

  it("a control on the page that shows every project clears the pick", async () => {
    openWithNav("/knowledge?project=shop-api", <ShowEveryProject />);
    await rulesCount();
    fireEvent.click(screen.getByRole("button", { name: "Show every project" }));
    await waitFor(() => expect(address()).toBe("/knowledge"));
    expect(usePickedProject.getState().project).toBeNull();
    fireEvent.click(within(sidebar()).getByRole("link", { name: /^Tools/ }));
    await waitFor(() => expect(address()).toBe("/tools"));
  });

  it("counts the sidebar's rules in the picked project", async () => {
    openWithNav("/knowledge", <div />);
    expect(await rulesCount()).toBe(rulesIn(null));
    cleanupAndOpen("/knowledge?project=shop-api");
    const picked = rulesIn("shop-api");
    expect(picked).toBeLessThan(rulesIn(null));
    await waitFor(async () => expect(await rulesCount()).toBe(picked));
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
      "/knowledge?type=learnings&project=shop-api",
      <KnowledgeRoute />,
    );
    const sheet = await openNewRule();
    expect(
      within(sheet).getByRole("combobox", { name: "For" }),
    ).toHaveTextContent("shop-api");
  });

  it("New rule starts For on Every project with All projects picked", async () => {
    openWithNav("/knowledge?type=learnings", <KnowledgeRoute />);
    const sheet = await openNewRule();
    expect(
      within(sheet).getByRole("combobox", { name: "For" }),
    ).toHaveTextContent("Every project");
  });
});

/** A fresh render at another address, as a reload would give. */
function cleanupAndOpen(path: string): void {
  cleanup();
  openWithNav(path, <div />);
}

/** Opens New rule with its key, once the rules are on screen. */
async function openNewRule(): Promise<HTMLElement> {
  await rulesCount();
  return waitFor(() => {
    fireEvent.keyDown(document.body, { key: "n" });
    return screen.getByRole("complementary", {
      name: `New ${KM_ONE.instructions}`,
    });
  });
}
