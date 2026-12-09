// A project's menu, on the shared fixture (shop-web, shop-api, docs): right-click a
// row on Projects or use its "...", the items in the app and in a plain browser,
// "Remove from Harbor..." with its confirm (nothing is deleted, the command, Undo),
// and Settings' hidden projects with "Bring back".
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ProjectsRoute from "@/routes/app/km/projects";

import type { HiddenProject } from "./connect-project";
import { HiddenProjectsSettings, shortPath } from "./hidden-projects";
import {
  menuNote,
  projectMenuItems,
  removeReason,
  removeWords,
  RESTART_HARBOR,
  supportOf,
} from "./project-menu";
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

const projects = [
  { path: "/projects", element: <ProjectsRoute /> },
  { path: "/projects/:repoId", element: <ProjectsRoute /> },
];

const LISTED = [
  { id: "shop-api", name: "shop-api", path: "/Users/me/code/shop-api" },
  { id: "shop-web", name: "shop-web", path: "/Users/me/code/shop-web" },
];

function inApp(overrides: Partial<NonNullable<Window["harbor"]>> = {}) {
  const bridge = {
    scanNow: vi.fn(() => Promise.resolve()),
    applyChanges: vi.fn(),
    undo: vi.fn(),
    openPath: vi.fn(),
    editors: vi.fn(() =>
      Promise.resolve({ found: ["Cursor", "TextEdit"], chosen: "Cursor" }),
    ),
    listedProjects: vi.fn(() => Promise.resolve(LISTED)),
    openProject: vi.fn(),
    hideProject: vi.fn(() => Promise.resolve({ ok: true as const })),
    showProject: vi.fn(() => Promise.resolve({ ok: true as const })),
    hiddenProjects: vi.fn(() =>
      Promise.resolve({ ok: true as const, projects: [] as HiddenProject[] }),
    ),
    ...overrides,
  };
  window.harbor = bridge;
  return bridge;
}

beforeEach(() => {
  hoisted.api = fakeApi();
  hoisted.toastError.mockClear();
  hoisted.toastSuccess.mockClear();
});

afterEach(() => {
  delete window.harbor;
});

async function rowOf(name: string): Promise<HTMLElement> {
  const list = await screen.findByRole("list", { name: "Projects" });
  return within(list).getByText(name).closest("li") as HTMLElement;
}

describe("the menu's items", () => {
  it("in the app: Open, Open in the chosen editor, Finder, Copy path, then Remove", () => {
    const items = projectMenuItems({
      support: "ready",
      editor: "Cursor",
      hasPath: true,
    });
    expect(items.map((item) => item.label)).toEqual([
      "Open",
      "Open in Cursor",
      "Show in the file manager",
      "Copy path",
      "Remove from Harbor…",
    ]);
    expect(items.every((item) => !item.disabled)).toBe(true);
    expect(items.find((item) => item.action === "remove")?.separated).toBe(
      true,
    );
  });

  it("never offers to open a folder in TextEdit", () => {
    const items = projectMenuItems({
      support: "ready",
      editor: "TextEdit",
      hasPath: true,
    });
    expect(items.map((item) => item.action)).not.toContain("editor");
  });

  it("in a plain browser: the folder items say where they work; Open and Remove stay", () => {
    const items = projectMenuItems({
      support: "browser",
      editor: null,
      hasPath: false,
    });
    const off = items.filter((item) => item.disabled);
    expect(off.map((item) => item.action)).toEqual([
      "editor",
      "finder",
      "copy",
    ]);
    expect(
      off.every(
        (item) => item.hint === "This works in the Harbor desktop app.",
      ),
    ).toBe(true);
    expect(menuNote(items)).toBe("This works in the Harbor desktop app.");
  });

  it("in an app older than this page: restart Harbor", () => {
    const items = projectMenuItems({
      support: "restart",
      editor: null,
      hasPath: false,
    });
    expect(menuNote(items)).toBe(RESTART_HARBOR);
    expect(
      menuNote(
        projectMenuItems({ support: "ready", editor: "Cursor", hasPath: true }),
      ),
    ).toBeNull();
  });

  it("trusts only what the running main process says it answers", () => {
    const all = {
      listedProjects: vi.fn(),
      openProject: vi.fn(),
      hideProject: vi.fn(),
      showProject: vi.fn(),
      hiddenProjects: vi.fn(),
    };
    const calls = Object.keys(all);
    expect(supportOf(null, "unknown")).toBe("browser");
    expect(supportOf({ addProject: vi.fn() }, "unknown")).toBe("restart");
    expect(supportOf(all, "failed")).toBe("restart");
    expect(supportOf(all, ["scanNow"])).toBe("restart");
    expect(supportOf(all, null)).toBe("checking");
    expect(supportOf(all, calls)).toBe("ready");
    // A preload from before `capabilities`: its calls are trusted.
    expect(supportOf(all, "unknown")).toBe("ready");
  });

  it("says in one line why Remove is off, never in its button", () => {
    expect(removeReason("browser", null)).toBe(
      "Removing works in the Harbor desktop app. Here, run the line above in a terminal.",
    );
    expect(removeReason("restart", null)).toBe(
      "Restart Harbor to get this. It was added in this update.",
    );
    const tooOld =
      "This version of the harbor command cannot hide projects yet. Run harbor update in your terminal, then try again.";
    expect(removeReason("ready", tooOld)).toBe(tooOld);
    expect(removeReason("ready", "some other trouble")).toBeNull();
    expect(removeReason("ready", null)).toBeNull();
  });

  it("says nothing is deleted, how to bring it back, and that Harbor stays on where it was on", () => {
    expect(removeWords("stocks", false)).toBe(
      "Harbor stops showing stocks. Nothing in the folder is deleted, and your agents still read its files. Bring it back any time in Settings.",
    );
    expect(removeWords("stocks", true)).toMatch(
      /Settings\. Harbor stays on there\.$/,
    );
  });

  it("writes a home folder as ~", () => {
    expect(shortPath("/Users/me/code/stocks")).toBe("~/code/stocks");
    expect(shortPath("/opt/code/stocks")).toBe("/opt/code/stocks");
  });
});

describe("Projects, right-click a row", () => {
  it("opens the menu, and Remove asks first, then hides it through the app", async () => {
    const bridge = inApp();
    renderAt("/projects", projects);
    fireEvent.contextMenu(await rowOf("shop-api"));
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(
        within(menu).getByRole("menuitem", { name: "Open in Cursor" }),
      ).toBeInTheDocument(),
    );
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Remove from Harbor…" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText("Remove shop-api from Harbor?"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        /Nothing in the folder is deleted, and your agents still read its files/,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("harbor projects hide shop-api"),
    ).toBeInTheDocument();
    expect(bridge.hideProject).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove from Harbor" }),
    );
    await waitFor(() =>
      expect(bridge.hideProject).toHaveBeenCalledWith("shop-api"),
    );
    await waitFor(() =>
      expect(hoisted.toastSuccess).toHaveBeenCalledWith(
        "Harbor no longer shows shop-api",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        }),
      ),
    );
    // Undo brings it back by the folder the app's scan listed.
    const options = hoisted.toastSuccess.mock.calls[0]?.[1] as {
      action: { onClick: () => void };
    };
    options.action.onClick();
    await waitFor(() =>
      expect(bridge.showProject).toHaveBeenCalledWith(
        "/Users/me/code/shop-api",
      ),
    );
  });

  it("opens the folder in the editor and in Finder, by the project's id", async () => {
    const bridge = inApp();
    renderAt("/projects", projects);
    fireEvent.contextMenu(await rowOf("shop-web"));
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(
        within(menu).getByRole("menuitem", {
          name: "Show in the file manager",
        }),
      ).not.toHaveAttribute("data-disabled"),
    );
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Show in the file manager" }),
    );
    expect(bridge.openProject).toHaveBeenCalledWith("shop-web", "finder");
  });

  it("has a ... button for people who don't right-click", async () => {
    inApp();
    renderAt("/projects", projects);
    const more = within(await rowOf("docs")).getByRole("button", {
      name: "More for docs",
    });
    fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
    const menu = await screen.findByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Remove from Harbor…" }),
    ).toBeInTheDocument();
  });

  /** Open the confirm on shop-api; answers the dialog and its Remove button. */
  async function openConfirm(): Promise<{
    dialog: HTMLElement;
    remove: HTMLElement;
  }> {
    renderAt("/projects", projects);
    fireEvent.contextMenu(await rowOf("shop-api"));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Remove from Harbor…" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    return {
      dialog,
      remove: within(dialog).getByRole("button", {
        name: "Remove from Harbor",
      }),
    };
  }

  it("in a plain browser: the button keeps its name, off, and one line says to run the command", async () => {
    renderAt("/projects", projects);
    fireEvent.contextMenu(await rowOf("shop-api"));
    const menu = await screen.findByRole("menu");
    const finder = within(menu).getByRole("menuitem", {
      name: "Show in the file manager",
    });
    expect(finder).toHaveAttribute("data-disabled");
    expect(finder).toHaveAttribute(
      "title",
      "This works in the Harbor desktop app.",
    );
    expect(
      within(menu).getByText("This works in the Harbor desktop app."),
    ).toBeInTheDocument();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Remove from Harbor…" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText("harbor projects hide shop-api"),
    ).toBeInTheDocument();
    const remove = within(dialog).getByRole("button", {
      name: "Remove from Harbor",
    });
    expect(remove).toBeDisabled();
    expect(
      within(dialog).getByText(
        "Removing works in the Harbor desktop app. Here, run the line above in a terminal.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/Needs the desktop app/)).toBeNull();
  });

  it("a new preload with an old main process (Cmd+R after an update): restart Harbor, never the raw IPC line", async () => {
    // The preload has every call; main has no handler for any new one, not even
    // `capabilities`, so the preload's own wrapper rejects with the restart line.
    const noHandler = () =>
      vi.fn(() => Promise.reject(new Error(RESTART_HARBOR)));
    const bridge = inApp({
      capabilities: noHandler(),
      hideProject: noHandler(),
    });
    const { dialog, remove } = await openConfirm();
    expect(
      await within(dialog).findByText(
        "Restart Harbor to get this. It was added in this update.",
      ),
    ).toBeInTheDocument();
    expect(remove).toBeDisabled();
    fireEvent.click(remove);
    expect(bridge.hideProject).not.toHaveBeenCalled();
    expect(
      within(dialog).queryByText(/No handler registered|remote method/),
    ).toBeNull();
  });

  it("restarts too when main answers but lists no hideProject", async () => {
    inApp({
      capabilities: vi.fn(() => Promise.resolve(["scanNow", "editors"])),
    });
    const { dialog, remove } = await openConfirm();
    expect(await within(dialog).findByText(RESTART_HARBOR)).toBeInTheDocument();
    expect(remove).toBeDisabled();
  });

  it("works when main lists every project call", async () => {
    const bridge = inApp({
      capabilities: vi.fn(() =>
        Promise.resolve([
          "listedProjects",
          "openProject",
          "hideProject",
          "showProject",
          "hiddenProjects",
          "capabilities",
        ]),
      ),
    });
    const { remove } = await openConfirm();
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);
    await waitFor(() =>
      expect(bridge.hideProject).toHaveBeenCalledWith("shop-api"),
    );
  });

  it("in a desktop app older than this page: restart Harbor", async () => {
    window.harbor = {
      scanNow: vi.fn(() => Promise.resolve()),
      applyChanges: vi.fn(),
      undo: vi.fn(),
      openPath: vi.fn(),
    };
    const { dialog, remove } = await openConfirm();
    expect(remove).toBeDisabled();
    expect(
      within(dialog).getByText(
        "Restart Harbor to get this. It was added in this update.",
      ),
    ).toBeInTheDocument();
  });

  it("when the installed harbor command is too old: run harbor update", async () => {
    const tooOld =
      "This version of the harbor command cannot hide projects yet. Run harbor update in your terminal, then try again.";
    inApp({
      hiddenProjects: vi.fn(() =>
        Promise.resolve({ ok: false as const, error: tooOld }),
      ),
    });
    const { dialog, remove } = await openConfirm();
    expect(await within(dialog).findByText(tooOld)).toBeInTheDocument();
    expect(remove).toBeDisabled();
  });

  it("puts no outline on the whole dialog", async () => {
    inApp();
    const { dialog, remove } = await openConfirm();
    expect(dialog.className).toContain("focus-visible:outline-none");
    expect(remove).toBeEnabled();
  });

  it("says why, when the app could not hide it", async () => {
    inApp({
      hideProject: vi.fn(() =>
        Promise.resolve({ ok: false as const, error: "disk full" }),
      ),
    });
    renderAt("/projects", projects);
    fireEvent.contextMenu(await rowOf("shop-api"));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Remove from Harbor…" }),
    );
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Remove from Harbor",
      }),
    );
    await waitFor(() =>
      expect(hoisted.toastError).toHaveBeenCalledWith(
        "Harbor didn't remove shop-api",
        "disk full",
      ),
    );
  });
});

describe("Settings, hidden projects", () => {
  const settings = [{ path: "/", element: <HiddenProjectsSettings /> }];

  it("lists each hidden project with Bring back", async () => {
    const bridge = inApp({
      hiddenProjects: vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          projects: [
            {
              name: "stocks",
              path: "/Users/me/code/stocks",
              connected: true,
              hiddenAt: "2026-12-07T10:00:00.000Z",
            },
          ],
        }),
      ),
    });
    renderAt("/", settings);
    const list = await screen.findByRole("list", { name: "Hidden projects" });
    expect(within(list).getByText("stocks")).toBeInTheDocument();
    expect(
      within(list).getByText(/~\/code\/stocks · Harbor still on/),
    ).toBeInTheDocument();
    fireEvent.click(
      within(list).getByRole("button", { name: "Bring back stocks" }),
    );
    await waitFor(() =>
      expect(bridge.showProject).toHaveBeenCalledWith("/Users/me/code/stocks"),
    );
    await waitFor(() =>
      expect(hoisted.toastSuccess).toHaveBeenCalledWith(
        "Harbor shows stocks again",
      ),
    );
  });

  it("says when none is hidden, and in a browser where the list is", async () => {
    inApp();
    const { unmount } = renderAt("/", settings);
    expect(await screen.findByText(/^None\./)).toBeInTheDocument();
    unmount();
    delete window.harbor;
    renderAt("/", settings);
    expect(
      screen.getByText(/^Open the Harbor app to see them/),
    ).toBeInTheDocument();
    expect(screen.getByText("harbor projects")).toBeInTheDocument();
  });

  it("in a desktop app older than this page, says to restart Harbor", () => {
    window.harbor = {
      scanNow: vi.fn(() => Promise.resolve()),
      applyChanges: vi.fn(),
      undo: vi.fn(),
      openPath: vi.fn(),
    };
    renderAt("/", settings);
    expect(screen.getByText(RESTART_HARBOR)).toBeInTheDocument();
  });
});
