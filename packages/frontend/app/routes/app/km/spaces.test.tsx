// The Spaces page: each Space with its repos, and every action on the same
// routes the `harbor spaces` and `harbor bind` commands call.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SpacesPage from "./spaces";

const get = vi.hoisted(() => vi.fn());
const post = vi.hoisted(() => vi.fn());
const put = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());
const toastFail = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/axios", () => ({
  default: { get, post, put, delete: del },
}));
vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: toastFail },
}));

vi.mock("@/stores/workspaces", () => {
  const state = {
    activeWorkspace: { id: "w1", name: "Local", spaces: [] },
    setActiveWorkspace: vi.fn(),
  };
  const useWorkspaceStore = ((selector: (s: unknown) => unknown) =>
    selector(state)) as unknown as {
    (selector: (s: unknown) => unknown): unknown;
    getState: () => typeof state;
  };
  useWorkspaceStore.getState = () => state;
  return { useWorkspaceStore };
});

vi.mock("@/stores/user", () => {
  const state = { user: { id: "u1" }, setUser: vi.fn() };
  const useUserStore = ((selector: (s: unknown) => unknown) =>
    selector(state)) as unknown as {
    (selector: (s: unknown) => unknown): unknown;
    getState: () => typeof state;
  };
  useUserStore.getState = () => state;
  return { useUserStore };
});

const GENERAL = { id: "p-general", name: "General", icon: null };
const SIDE = { id: "p-side", name: "Side", icon: "🧪" };
const SHOP = "https://github.com/acme/shop-api";
const DOCS = "https://github.com/acme/docs";

let spaces = [
  { ...GENERAL, rulesLive: 12, sources: [] },
  { ...SIDE, rulesLive: 0, sources: [] },
];
let bindings = [
  { id: "b-shop", originUrl: SHOP, displayName: null, spaceId: GENERAL.id },
  { id: "b-docs", originUrl: DOCS, displayName: null, spaceId: null },
];

function serve(): void {
  get.mockImplementation((url: string) => {
    if (url === "/workspaces/w1/context/sources/tree") {
      return Promise.resolve({
        data: {
          success: true,
          data: { workspaceRoot: { sources: [] }, spaces },
        },
      });
    }
    if (url === "/workspaces/w1/context/repo-bindings") {
      return Promise.resolve({ data: { success: true, data: bindings } });
    }
    if (url === "/workspaces/w1/context/outside-repos") {
      return Promise.resolve({
        data: { success: true, data: { spaceId: null, space: null } },
      });
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

function renderPage(path = "/spaces"): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/spaces" element={<SpacesPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Radix menus open on pointerdown. */
function openMenu(trigger: HTMLElement): void {
  fireEvent.pointerDown(
    trigger,
    new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
  );
}

beforeEach(() => {
  [get, post, put, del, toastSuccess, toastFail].forEach((fn) =>
    fn.mockReset(),
  );
  spaces = [
    { ...GENERAL, rulesLive: 12, sources: [] },
    { ...SIDE, rulesLive: 0, sources: [] },
  ];
  bindings = [
    { id: "b-shop", originUrl: SHOP, displayName: null, spaceId: GENERAL.id },
    { id: "b-docs", originUrl: DOCS, displayName: null, spaceId: null },
  ];
  serve();
  put.mockImplementation((_url: string, body: { spaceId: string | null }) =>
    Promise.resolve({
      data: { success: true, data: { ...bindings[0], ...body } },
    }),
  );
});

afterEach(() => {
  delete window.harbor;
});

describe("the Spaces page", () => {
  it("lists each Space with its repos and learnings, then the repos in no Space", async () => {
    renderPage();
    const general = await screen.findByRole("button", { name: /General/ });
    expect(general).toHaveTextContent("shop-api");
    expect(general).toHaveTextContent("12");
    expect(screen.getByRole("button", { name: /Side/ })).toHaveTextContent(
      "No repos yet",
    );
    expect(
      screen.getByRole("button", { name: /Repos in no Space/ }),
    ).toHaveTextContent("docs");
    expect(
      screen.getByRole("button", { name: /Work outside a repo/ }),
    ).toHaveTextContent("Off");
    expect(
      screen.getByText(/A Space keeps one project's learnings apart/),
    ).toBeInTheDocument();
  });

  it("explains a second Space when there is only one", async () => {
    spaces = [{ ...GENERAL, rulesLive: 1, sources: [] }];
    renderPage();
    expect(
      await screen.findByText(/You have one Space, so every repo shares/),
    ).toBeInTheDocument();
  });

  it("says what a Space is for when there are none", async () => {
    spaces = [];
    bindings = [];
    renderPage();
    expect(await screen.findByText("No Spaces yet")).toBeInTheDocument();
  });

  it("opens a Space beside the list with its repos and the terminal line", async () => {
    renderPage("/spaces?open=p-general");
    const pane = await screen.findByRole("complementary", { name: "General" });
    expect(within(pane).getByText("shop-api")).toBeInTheDocument();
    expect(within(pane).getByText(SHOP)).toBeInTheDocument();
    expect(pane).toHaveTextContent('harbor spaces show "General"');
  });

  it("moves a repo to another Space over the route harbor spaces move uses", async () => {
    renderPage("/spaces?open=p-general");
    const pane = await screen.findByRole("complementary", { name: "General" });
    openMenu(within(pane).getByRole("button", { name: "Move shop-api" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Side/ }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "/workspaces/w1/context/repo-bindings/b-shop",
        { spaceId: SIDE.id },
      ),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("Moved shop-api to Side."),
    );
  });

  it("takes a repo out of its Space, and says Harbor stays on there", async () => {
    renderPage("/spaces?open=p-general");
    const pane = await screen.findByRole("complementary", { name: "General" });
    openMenu(within(pane).getByRole("button", { name: "Move shop-api" }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Take out of this Space" }),
    );
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "/workspaces/w1/context/repo-bindings/b-shop",
        { spaceId: null },
      ),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "Took shop-api out of General. Harbor stays on there.",
      ),
    );
  });

  // Decided 2026-12-09: the menu lists projects with Harbor on; the rest are
  // turned on from Projects, which it links to.
  it("offers only projects with Harbor on, links Projects for the rest, and binds a picked folder through the desktop app", async () => {
    const bindProject = vi.fn(async () => ({
      ok: true as const,
      project: { id: "billing", name: "billing", path: "/code/billing" },
    }));
    window.harbor = {
      bindProject,
      listedProjects: async () => [
        {
          id: "billing",
          name: "billing",
          path: "/code/billing",
          origin: "https://github.com/acme/billing",
        },
      ],
      capabilities: async () => ["bindProject", "listedProjects"],
    } as unknown as NonNullable<Window["harbor"]>;
    renderPage("/spaces?open=p-side");
    const pane = await screen.findByRole("complementary", { name: "Side" });
    openMenu(within(pane).getByRole("button", { name: "Bind a repo" }));
    expect(
      await screen.findByRole("menuitem", { name: /docs/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /billing/ })).toBeNull();
    expect(
      screen.getByRole("menuitem", {
        name: "Projects with Harbor off are on Projects.",
      }),
    ).toHaveAttribute("href", "/projects");
    fireEvent.click(screen.getByRole("menuitem", { name: /Pick a folder/ }));
    await waitFor(() =>
      expect(bindProject).toHaveBeenCalledWith(null, SIDE.id),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("billing is in Side now."),
    );
  });

  it("in a plain browser, still moves bound repos, and says how to bind a new one", async () => {
    renderPage("/spaces?open=p-side");
    const pane = await screen.findByRole("complementary", { name: "Side" });
    openMenu(within(pane).getByRole("button", { name: "Bind a repo" }));
    expect(
      await screen.findByText(/Here, run harbor bind --space in the repo/),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("menuitem", { name: /docs/ }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "/workspaces/w1/context/repo-bindings/b-docs",
        { spaceId: SIDE.id },
      ),
    );
  });

  it("deletes an empty Space after one grey confirm, over the route harbor spaces rm uses", async () => {
    del.mockResolvedValue({ data: { success: true } });
    renderPage("/spaces?open=p-side");
    const pane = await screen.findByRole("complementary", { name: "Side" });
    fireEvent.click(within(pane).getByRole("button", { name: "Delete space" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Nothing is filed in it");
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete space" }),
    );
    await waitFor(() => expect(del).toHaveBeenCalledWith("/spaces/p-side"));
  });

  it("asks for the name of a Space that holds learnings before deleting it", async () => {
    renderPage("/spaces?open=p-general");
    const pane = await screen.findByRole("complementary", { name: "General" });
    fireEvent.click(within(pane).getByRole("button", { name: "Delete space" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("The 12 rules filed in it");
    expect(dialog).toHaveTextContent("Its repo stays on, in no Space.");
    const confirm = within(dialog).getByRole("button", {
      name: "Delete space",
    });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "General" },
    });
    expect(confirm).toBeEnabled();
  });

  it("keeps the last Space: its Delete is off", async () => {
    spaces = [{ ...GENERAL, rulesLive: 0, sources: [] }];
    renderPage("/spaces?open=p-general");
    const pane = await screen.findByRole("complementary", { name: "General" });
    expect(
      within(pane).getByRole("button", { name: "Delete space" }),
    ).toBeDisabled();
  });
});
