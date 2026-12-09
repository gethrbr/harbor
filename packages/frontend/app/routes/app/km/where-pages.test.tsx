// Projects, Agents and Machines on the shared four-agent fixture: each page
// renders what the grid knows, links a gap to its fix, and Machines offers
// Rescan only inside the Harbor app.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeApi, renderAt } from "@/components/km/test-kit";
import { useBreadcrumbStore } from "@/stores/breadcrumb";

import AgentsRoute from "./agents";
import MachinesRoute from "./machines";
import ProjectsRoute from "./projects";

const hoisted = vi.hoisted(() => ({ api: null as unknown }));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));

beforeEach(() => {
  hoisted.api = fakeApi();
});

afterEach(() => {
  delete window.harbor;
});

const projects = [
  { path: "/projects", element: <ProjectsRoute /> },
  { path: "/projects/:repoId", element: <ProjectsRoute /> },
];
const agents = [
  { path: "/agents", element: <AgentsRoute /> },
  { path: "/agents/:agentId", element: <AgentsRoute /> },
];

describe("Projects", () => {
  it("lists every project, each linking to its own page", async () => {
    renderAt("/projects", projects);
    const list = await screen.findByRole("list", { name: "Projects" });
    for (const name of ["docs", "shop-api", "shop-web"]) {
      expect(within(list).getByText(name).closest("a")).toHaveAttribute(
        "href",
        `/projects/${name}`,
      );
    }
  });

  it("opens one project: who misses what, one action, and its rules", async () => {
    renderAt("/projects/shop-api", projects);
    expect(
      await screen.findByRole("heading", { level: 1, name: "shop-api" }),
    ).toBeInTheDocument();
    // One line answers the page's question; no card per agent.
    expect(
      screen.getByText("4 rules here. Codex and Copilot miss 3."),
    ).toBeInTheDocument();
    const strip = screen.getByRole("navigation", { name: "Agents here" });
    for (const name of ["Claude Code", "Codex", "Cursor", "Copilot"]) {
      expect(within(strip).getByText(name)).toBeInTheDocument();
    }
    // A strip item filters the table to what that agent misses here.
    expect(within(strip).getByText("Codex").closest("a")).toHaveAttribute(
      "href",
      "/projects/shop-api?missing=codex",
    );
    // Under it, the Rules table for this project.
    expect(
      await screen.findByRole("searchbox", { name: "Search rules" }),
    ).toBeInTheDocument();
  });

  // Fresh-eyes F9: a project's notes count opens Notes on that project only.
  it("its notes count opens Notes filtered to that project", async () => {
    renderAt("/projects/shop-web", projects);
    const notes = await screen.findByRole("link", { name: "3 memories" });
    expect(notes).toHaveAttribute(
      "href",
      "/knowledge?type=notes&repo=shop-web",
    );
  });

  it("narrows the table to what one agent misses", async () => {
    renderAt("/projects/shop-api?missing=codex", projects);
    const strip = await screen.findByRole("navigation", {
      name: "Agents here",
    });
    expect(within(strip).getByText("Codex").closest("a")).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(await screen.findByText("3 rules")).toBeInTheDocument();
  });

  it("names the project in the top trail by its own name", async () => {
    renderAt("/projects/shop-api", projects);
    await screen.findByRole("heading", { level: 1, name: "shop-api" });
    expect(useBreadcrumbStore.getState().pageLabel).toBe("shop-api");
  });

  it("says so when the project is unknown", async () => {
    renderAt("/projects/nope", projects);
    expect(
      await screen.findByText("Harbor doesn't know this project"),
    ).toBeInTheDocument();
  });
});

describe("Agents", () => {
  it("lists the agents found on this Mac", async () => {
    renderAt("/agents", agents);
    const list = await screen.findByRole("list", { name: "Agents" });
    expect(within(list).getByText("Codex").closest("a")).toHaveAttribute(
      "href",
      "/agents/codex",
    );
    // One line under the bar that leads with the answer, no second title.
    expect(
      screen.getByText(
        /of your rules\. Open one to see where\.$|reads all your rules\.$/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
  });

  it("names the agent in the top trail by its label, not its id", async () => {
    renderAt("/agents/claude", agents);
    await screen.findByRole("heading", { level: 1, name: "Claude Code" });
    expect(useBreadcrumbStore.getState().pageLabel).toBe("Claude Code");
  });

  it("opens one agent: where it gets rules, as a strip over its rules", async () => {
    renderAt("/agents/codex", agents);
    const strip = await screen.findByRole("navigation", {
      name: "Where Codex gets rules",
    });
    expect(
      screen.getByRole("heading", { level: 1, name: "Codex" }),
    ).toBeInTheDocument();
    // All projects comes first, then each project.
    expect(within(strip).getAllByRole("link")[0]).toHaveTextContent(
      "All projects",
    );
    expect(screen.getByText(/^Codex reads \d+ rules?\./)).toBeInTheDocument();
  });

  it("refuses an id that is not an agent", async () => {
    renderAt("/agents/windsurf", agents);
    expect(
      await screen.findByText("Harbor doesn't know this agent"),
    ).toBeInTheDocument();
  });
});

describe("Machines", () => {
  it("shows this Mac's agents and hides Rescan in a plain browser", async () => {
    renderAt("/machines", [{ path: "/machines", element: <MachinesRoute /> }]);
    const list = await screen.findByRole("list", {
      name: "Agents on this computer",
    });
    expect(within(list).getByText("Claude Code")).toBeInTheDocument();
    expect(
      screen.getByText(/Your other machines will show up here later/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Rescan/ })).toBeNull();
  });

  it("rescans through the Harbor app", async () => {
    const scanNow = vi.fn(() => Promise.resolve());
    window.harbor = {
      scanNow,
      applyChanges: vi.fn(),
      undo: vi.fn(),
      openPath: vi.fn(),
    };
    renderAt("/machines", [{ path: "/machines", element: <MachinesRoute /> }]);
    fireEvent.click(await screen.findByRole("button", { name: /Rescan/ }));
    await waitFor(() => expect(scanNow).toHaveBeenCalledTimes(1));
  });
});
