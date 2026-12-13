// Connected or found, on the shared fixture with shop-web connected and shop-api and
// docs only found: the marks on Projects and a project's page, Connect and "Add a
// project" through the Harbor app (a plain browser says the app is needed), and
// To fix, which never asks to connect.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeSummary } from "@/lib/api/knowledge-contract";
import ProjectsRoute from "@/routes/app/km/projects";
import SetupRoute from "@/routes/app/km/setup";

import { connectedById } from "./connect-project";
import { fakeApi, renderAt } from "./test-kit";

const hoisted = vi.hoisted(() => ({
  api: null as unknown,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));

vi.mock("@/lib/api/error-toast", () => ({
  toastError: hoisted.toastError,
  toastApiError: vi.fn(),
  ERROR_TOAST_MS: 8000,
}));

vi.mock("sonner", () => ({
  toast: { success: hoisted.toastSuccess, error: vi.fn() },
}));

const CONNECTED: Record<string, boolean> = {
  "shop-web": true,
  "shop-api": false,
  docs: false,
};

/** The fixture's summary with each repo marked, as a new CLI's scan says. */
function connectedApi(marks: Record<string, boolean> | null = CONNECTED): Api {
  const base = fakeApi();
  return {
    ...base,
    get: async (url, config) => {
      const answer = await base.get(url, config);
      if (url !== "/knowledge/summary" || marks === null) return answer;
      const summary = answer.data as KnowledgeSummary;
      return {
        data: {
          ...summary,
          repos: summary.repos.map((repo) => ({
            ...repo,
            connected: marks[repo.id] === true,
          })),
        },
      };
    },
  };
}

const projects = [
  { path: "/projects", element: <ProjectsRoute /> },
  { path: "/projects/:repoId", element: <ProjectsRoute /> },
];

const base = {
  scanNow: vi.fn(() => Promise.resolve()),
  applyChanges: vi.fn(),
  undo: vi.fn(),
  openPath: vi.fn(),
};

beforeEach(() => {
  hoisted.api = connectedApi();
  hoisted.toastError.mockClear();
  hoisted.toastSuccess.mockClear();
});

afterEach(() => {
  delete window.harbor;
});

describe("the model", () => {
  it("says nothing about connected for a scan from an older CLI", () => {
    expect(connectedById([{ id: "a", name: "a" }])).toBeNull();
    expect(
      connectedById([
        { id: "a", name: "a", connected: true },
        { id: "b", name: "b", connected: false },
      ]),
    ).toEqual(
      new Map([
        ["a", true],
        ["b", false],
      ]),
    );
  });
});

describe("Projects", () => {
  it("marks each project Harbor on or Harbor off", async () => {
    renderAt("/projects", projects);
    const list = await screen.findByRole("list", { name: "Projects" });
    const rowOf = (name: string): HTMLElement =>
      within(list).getByText(name).closest("li") as HTMLElement;
    await waitFor(() =>
      expect(within(rowOf("shop-web")).getByText("Harbor on")).toBeTruthy(),
    );
    expect(within(rowOf("shop-api")).getByText("Harbor off")).toBeTruthy();
  });

  it("shows no mark when the scan does not say", async () => {
    hoisted.api = connectedApi(null);
    renderAt("/projects", projects);
    await screen.findByRole("list", { name: "Projects" });
    expect(screen.queryByText("Harbor on")).toBeNull();
    expect(screen.queryByText("Harbor off")).toBeNull();
  });

  it("offers Turn Harbor on where it is off, and says in one line what on adds", async () => {
    renderAt("/projects/shop-api", projects);
    expect(
      await screen.findByRole("button", { name: "Turn Harbor on" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /^Harbor off\. Harbor on adds blocked commands and remembers what your agents learn in this project\. Harbor reads its files either way\.$/,
      ),
    ).toBeInTheDocument();
  });

  it("has no Turn Harbor on where Harbor is on", async () => {
    renderAt("/projects/shop-web", projects);
    await waitFor(() => expect(screen.getByText("Harbor on")).toBeTruthy());
    // By its words, not by role: the page draws about 470 buttons, and a role
    // query by name works out every one's accessible name (about 1s in jsdom,
    // over 4s under a full run's load) to find none.
    expect(screen.queryByText("Turn Harbor on")).toBeNull();
  });

  it("connects through the Harbor app and goes to the project", async () => {
    const connectProject = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        project: { id: "shop-api", name: "shop-api", path: "/u/shop-api" },
      }),
    );
    window.harbor = { ...base, connectProject };
    renderAt("/projects/shop-api", projects);
    fireEvent.click(
      await screen.findByRole("button", { name: "Turn Harbor on" }),
    );
    await waitFor(() =>
      expect(connectProject).toHaveBeenCalledWith("shop-api"),
    );
    await waitFor(() =>
      expect(hoisted.toastSuccess).toHaveBeenCalledWith(
        "Harbor is on in shop-api",
        expect.anything(),
      ),
    );
  });

  // polish-sweep, 2026-12-07: a red toast for an expected state. In a plain
  // browser the button is off, and says why on hover, as every write is.
  it("is off in a plain browser, with no error", async () => {
    renderAt("/projects/shop-api", projects);
    const button = await screen.findByRole("button", {
      name: "Turn Harbor on",
    });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(hoisted.toastError).not.toHaveBeenCalled();
  });
});

describe("Add a project", () => {
  it("is off in a plain browser, with no error, and opens nothing", async () => {
    renderAt("/projects", projects);
    const button = await screen.findByRole("button", { name: "Add a project" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(hoisted.toastError).not.toHaveBeenCalled();
  });

  it("opens the picker through the app and goes to the new project", async () => {
    const addProject = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        project: { id: "shop-api", name: "shop-api", path: "/u/shop-api" },
      }),
    );
    window.harbor = { ...base, addProject };
    renderAt("/projects", projects);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add a project" }),
    );
    await waitFor(() => expect(addProject).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByRole("navigation", { name: "Agents here" }),
    ).toBeInTheDocument();
  });

  it("says why a folder was refused, and stays quiet on Cancel", async () => {
    const addProject = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: "photos is not a project Harbor can connect.",
      })
      .mockResolvedValueOnce({ ok: false, cancelled: true });
    window.harbor = { ...base, addProject };
    renderAt("/projects", projects);
    const button = await screen.findByRole("button", { name: "Add a project" });
    fireEvent.click(button);
    await waitFor(() =>
      expect(hoisted.toastError).toHaveBeenCalledWith(
        "Harbor didn't add this folder",
        "photos is not a project Harbor can connect.",
      ),
    );
    fireEvent.click(button);
    await waitFor(() => expect(addProject).toHaveBeenCalledTimes(2));
    expect(hoisted.toastError).toHaveBeenCalledTimes(1);
  });

  it("asks for an update in a Harbor app too old to connect a project", async () => {
    window.harbor = { ...base };
    renderAt("/projects", projects);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add a project" }),
    );
    expect(hoisted.toastError).toHaveBeenCalledWith(
      "Update the Harbor app",
      expect.stringMatching(/too old to turn Harbor on in a project/),
    );
  });
});

describe("To fix", () => {
  // Decided 2026-12-07: a person may not want to connect. Connecting is
  // offered in onboarding and on Projects, never again on To fix.
  it("never asks to connect, even with found projects where agents work", async () => {
    renderAt("/fix", [{ path: "/fix", element: <SetupRoute /> }]);
    // What each agent reads is always shown on To fix.
    await screen.findByText("Your agents");
    expect(screen.queryByText("Where Harbor isn't connected")).toBeNull();
    expect(screen.queryByRole("button", { name: "Turn Harbor on" })).toBeNull();
  });

  it("marks a project Harbor off wherever it is named", async () => {
    renderAt("/fix", [{ path: "/fix", element: <SetupRoute /> }]);
    // The table is folded under the list.
    fireEvent.click(
      await screen.findByRole("button", { name: /^Place by place/ }),
    );
    const table = await screen.findByRole("table", {
      name: "What each agent reads, by place",
    });
    const header = (name: string): HTMLElement =>
      within(table)
        .getAllByRole("rowheader")
        .find((cell) => cell.textContent?.startsWith(name)) as HTMLElement;
    expect(header("shop-api")).toHaveTextContent(/^shop-api\s*Harbor off/);
    expect(header("shop-web")).not.toHaveTextContent("Harbor off");
  });

  // One way to open a row on every page: a pane beside the list, not a
  // sheet over it.
  it("opens a cell in the side pane beside the list, and closes it", async () => {
    renderAt("/fix?place=shop-web&agent=claude", [
      { path: "/fix", element: <SetupRoute /> },
    ]);
    const pane = await screen.findByRole("complementary", {
      name: /in shop-web$/,
    });
    expect(within(pane).getByText("What it reads")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(within(pane).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: /in shop-web$/ }),
      ).toBeNull(),
    );
  });
});
