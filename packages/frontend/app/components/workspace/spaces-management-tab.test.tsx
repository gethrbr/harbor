import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Workspace } from "@/lib/types/interfaces";

import { SpacesManagementTab } from "./spaces-management-tab";

const get = vi.hoisted(() => vi.fn());
const post = vi.hoisted(() => vi.fn());
const put = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/axios", () => ({
  default: { get, post, put, delete: del },
}));
vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: vi.fn() },
}));

vi.mock("@/stores/workspaces", () => {
  const state = {
    activeWorkspace: { id: "w1", name: "Acme", spaces: [] },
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
  const state = { user: { id: "u-owner" }, setUser: vi.fn() };
  const useUserStore = ((selector: (s: unknown) => unknown) =>
    selector(state)) as unknown as {
    (selector: (s: unknown) => unknown): unknown;
    getState: () => typeof state;
  };
  useUserStore.getState = () => state;
  return { useUserStore };
});

const HELIX = { id: "p-helix", name: "Helix", icon: "🧬" };
const WEB = { id: "p-web", name: "Web", icon: "🌐" };

const TREE = {
  workspaceRoot: { sources: [] },
  spaces: [
    {
      ...HELIX,
      rulesLive: 9,
      sources: [{ id: "s1" }, { id: "s2" }, { id: "s3" }],
    },
    { ...WEB, rulesLive: 0, sources: [] },
  ],
};

const REACH = {
  spaces: [
    { id: HELIX.id, name: HELIX.name, repos: 2 },
    { id: WEB.id, name: WEB.name, repos: 0 },
  ],
  totalRepos: 2,
  unreachableRepos: 0,
  rescopeSentence: "",
};

const workspace = { id: "w1", name: "Acme" } as unknown as Workspace;

/** Where work outside a repo goes, as `GET .../context/outside-repos` says. */
let outsideRepos: { spaceId: string | null; space: unknown } = {
  spaceId: null,
  space: null,
};

function renderTab() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SpacesManagementTab workspace={workspace} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Open a row's `⋯` menu. Radix opens on pointerdown, not click. */
async function openRowMenu(spaceName: string) {
  const trigger = await screen.findByLabelText(`${spaceName} actions`);
  fireEvent.pointerDown(
    trigger,
    new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
  );
  return trigger;
}

beforeEach(() => {
  [get, post, put, del, toastSuccess].forEach((fn) => fn.mockReset());
  outsideRepos = { spaceId: null, space: null };
  get.mockImplementation((url: string) => {
    if (url === "/workspaces/w1/context/sources/tree") {
      return Promise.resolve({ data: { success: true, data: TREE } });
    }
    if (url === "/workspaces/w1/context/outside-repos") {
      return Promise.resolve({ data: { success: true, data: outsideRepos } });
    }
    if (url === "/workspaces/w1/context/fleet/spaces") {
      return Promise.resolve({ data: { success: true, data: REACH } });
    }
    if (url === `/spaces/${HELIX.id}`) {
      return Promise.resolve({
        data: { ...HELIX, description: "The graph code" },
      });
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  post.mockResolvedValue({ data: { id: "p-new", name: "Design" } });
  put.mockResolvedValue({
    data: { success: true, data: { ...HELIX, name: "Helix Core" } },
  });
  del.mockResolvedValue({ data: { success: true, data: {} } });
});

describe("Spaces: the list", () => {
  it("titles the list, with its count", async () => {
    const { container } = renderTab();
    await screen.findByText("Helix");

    const sections = [...container.querySelectorAll("section")];
    expect(sections).toHaveLength(1);
    const [title, count] = [
      ...(sections[0].querySelector("h2")?.children ?? []),
    ].map((span) => span.textContent);
    expect(title).toBe("Spaces");
    expect(count).toBe("2");
  });

  it("lists the tree's spaces even though the workspace store has none", async () => {
    renderTab();

    expect(await screen.findByText("Helix")).toBeTruthy();
    expect(screen.getByText("Web")).toBeTruthy();
    expect(get.mock.calls.map(([u]) => u)).toContain(
      "/workspaces/w1/context/sources/tree",
    );
  });

  it("says a repo is REACHED, never had", async () => {
    renderTab();

    const helix = await screen.findByText(/^9 rules ·/);
    await waitFor(() => expect(helix.textContent).toMatch(/reaches 2 repos/));
    expect(helix.textContent).not.toMatch(/\b2 repos\b(?<!reaches 2 repos)/);
  });

  it("offers a way out of an empty workspace", async () => {
    get.mockImplementation((url: string) => {
      if (url === "/workspaces/w1/context/sources/tree") {
        return Promise.resolve({
          data: {
            success: true,
            data: { workspaceRoot: { sources: [] }, spaces: [] },
          },
        });
      }
      return Promise.resolve({
        data: { success: true, data: { ...REACH, spaces: [] } },
      });
    });
    renderTab();

    expect(await screen.findByText("No spaces yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: /New space/ })).toBeTruthy();
  });

  it("says the list could not load, not that there are no spaces", async () => {
    const serve = get.getMockImplementation();
    get.mockImplementation((url: string) =>
      url === "/workspaces/w1/context/sources/tree"
        ? Promise.reject(new Error("Request failed with status code 500"))
        : serve?.(url),
    );
    renderTab();

    expect(await screen.findByText(/Couldn't load your spaces/)).toBeTruthy();
    expect(screen.queryByText("No spaces yet")).toBeNull();

    // The control: Try again reads the tree again and the rows come back.
    get.mockImplementation((url: string) => serve?.(url));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Helix")).toBeTruthy();
  });
});

describe("Spaces: the local edition", () => {
  // One person, so the row counts rules and repos only.
  it("shows the rules and the repos, and no third count", async () => {
    renderTab();

    const helix = await screen.findByText(/^9 rules ·/);
    await waitFor(() => expect(helix.textContent).toMatch(/reaches 2 repos/));
    expect(helix.textContent?.split(" · ")).toHaveLength(2);
  });
});

describe("Spaces: create", () => {
  it("posts the new space to the workspace", async () => {
    renderTab();
    await screen.findByText("Helix");

    fireEvent.click(screen.getByRole("button", { name: /New space/ }));
    fireEvent.change(await screen.findByPlaceholderText("Engineering"), {
      target: { value: "Design" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create space" }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [url, body] = post.mock.calls[0]!;
    expect(url).toBe("/workspaces/w1/spaces");
    expect(body).toMatchObject({ name: "Design" });
    // `workspaceId` travels in the PATH, never the body.
    expect(body).not.toHaveProperty("workspaceId");
  });

  it("refuses a name another space already has", async () => {
    renderTab();
    await screen.findByText("Helix");

    fireEvent.click(screen.getByRole("button", { name: /New space/ }));
    fireEvent.change(await screen.findByPlaceholderText("Engineering"), {
      target: { value: "  helix " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create space" }));

    expect(
      await screen.findByText(/already exists in the workspace/),
    ).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("Spaces: edit", () => {
  it("loads the space before prefilling, so a rename cannot blank the description", async () => {
    renderTab();
    await openRowMenu("Helix");

    fireEvent.click(await screen.findByText("Rename & edit"));

    await waitFor(() =>
      expect(get.mock.calls.map(([u]) => u)).toContain(`/spaces/${HELIX.id}`),
    );
    await waitFor(() =>
      expect(screen.getByDisplayValue("The graph code")).toBeTruthy(),
    );
  });

  it("unwraps the response envelope, so the toast names the space", async () => {
    renderTab();
    await openRowMenu("Helix");
    fireEvent.click(await screen.findByText("Rename & edit"));
    await screen.findByDisplayValue("Helix");

    fireEvent.change(screen.getByDisplayValue("Helix"), {
      target: { value: "Helix Core" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![0]).toBe(`/spaces/${HELIX.id}`);
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        expect.stringContaining("Helix Core"),
      ),
    );
  });
});

describe("Spaces: delete", () => {
  it("names only what deleting actually destroys", async () => {
    renderTab();
    await openRowMenu("Helix");
    fireEvent.click(await screen.findByText("Delete space"));

    const dialog = await screen.findByRole("dialog");
    // The control for the two absences below.
    expect(dialog.textContent).toMatch(/9 rules/);
    expect(dialog.textContent).toMatch(/3 items/);
    expect(dialog.textContent).not.toMatch(/comment/i);
    expect(dialog.textContent).not.toMatch(/attachment/i);
    expect(dialog.textContent).not.toMatch(/board/i);
    expect(dialog.textContent).toMatch(/not.*disconnected/i);
  });

  it("counts a line only when there is something to count", async () => {
    renderTab();
    // `Web` is the empty Space in the fixture: 0 rules, 0 items.
    await openRowMenu("Web");
    fireEvent.click(await screen.findByText("Delete space"));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).not.toMatch(/\b0 rules\b/);
    expect(dialog.textContent).not.toMatch(/\b0 items\b/);
    expect(dialog.textContent).toMatch(/Any facts scoped/);
  });

  it("holds the delete until the name is typed exactly", async () => {
    renderTab();
    await openRowMenu("Helix");
    fireEvent.click(await screen.findByText("Delete space"));

    const confirm = await screen.findByRole("button", {
      name: /Delete space/,
    });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText("Helix"), {
      target: { value: "helix" },
    });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText("Helix"), {
      target: { value: "Helix" },
    });
    expect(confirm).not.toBeDisabled();

    fireEvent.click(confirm);
    await waitFor(() => expect(del).toHaveBeenCalledWith(`/spaces/p-helix`));
  });

  it("offers no delete on the workspace's only Space", async () => {
    get.mockImplementation((url: string) => {
      if (url === "/workspaces/w1/context/sources/tree") {
        return Promise.resolve({
          data: {
            success: true,
            data: {
              workspaceRoot: { sources: [] },
              spaces: [TREE.spaces[0]],
            },
          },
        });
      }
      if (url === "/workspaces/w1/context/fleet/spaces") {
        return Promise.resolve({ data: { success: true, data: REACH } });
      }
      return Promise.resolve({ data: [] });
    });
    renderTab();
    await openRowMenu("Helix");
    expect(await screen.findByText("Rename & edit")).toBeTruthy();
    expect(screen.queryByText("Delete space")).toBeNull();
  });

  it("says when the Space receives work outside a repo, and that deleting turns it off", async () => {
    outsideRepos = { spaceId: HELIX.id, space: HELIX };
    renderTab();
    // The read has answered before the dialog opens.
    await waitFor(() =>
      expect(get.mock.calls.map(([u]) => u)).toContain(
        "/workspaces/w1/context/outside-repos",
      ),
    );
    await openRowMenu("Helix");
    fireEvent.click(await screen.findByText("Delete space"));

    expect(
      await screen.findByText(
        "Work outside a repo goes to this Space. Deleting it turns that off.",
      ),
    ).toBeInTheDocument();
  });

  it("says nothing about work outside a repo for a Space that does not receive it", async () => {
    outsideRepos = { spaceId: HELIX.id, space: HELIX };
    renderTab();
    await waitFor(() =>
      expect(get.mock.calls.map(([u]) => u)).toContain(
        "/workspaces/w1/context/outside-repos",
      ),
    );
    await openRowMenu("Web");
    fireEvent.click(await screen.findByText("Delete space"));

    const dialog = await screen.findByRole("dialog");
    // The control: the dialog is up and drew its consequences.
    expect(dialog.textContent).toMatch(/not.*disconnected/i);
    expect(dialog.textContent).not.toMatch(/outside a repo/);
  });
});
