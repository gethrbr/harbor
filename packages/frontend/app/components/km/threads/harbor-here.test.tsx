import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RepoBindingRow } from "@/lib/api/repo-bindings";

import {
  agentLink,
  type FolderCheck,
  type FolderSetupReply,
  HarborHereHint,
  HarborHereRows,
  NewChatFolderOffer,
  projectForFolder,
  recordingOn,
} from "./harbor-here";

const data = vi.hoisted(() => ({
  repos: [] as { id: string; name: string; connected?: boolean }[],
  bindings: [] as RepoBindingRow[],
  spaces: [] as { id: string; name: string }[],
  moved: [] as { bindingId: string; spaceId: string | null }[],
}));

vi.mock("@/components/km/api", () => ({
  kmKeys: { all: ["km"] },
  useSummary: () => ({ data: { repos: data.repos } }),
}));
vi.mock("@/components/km/project-menu", () => ({
  useMainCapabilities: () => "unknown",
}));
vi.mock("@/lib/api/repo-bindings", () => ({
  useRepoBindings: () => ({ data: data.bindings }),
  useMoveRepo: () => ({
    isPending: false,
    mutate: (input: { bindingId: string; spaceId: string | null }) =>
      data.moved.push(input),
  }),
}));
vi.mock("@/lib/api/knowledge-tree", () => ({
  useKnowledgeTree: () => ({ data: { spaces: data.spaces } }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const FOLDER = "/Users/dev/shop";
const SHOP = {
  id: "shop",
  name: "shop",
  path: FOLDER,
  origin: "github.com/acme/shop",
};

const line = (
  label: string,
  state: FolderCheck["state"],
  extra: Partial<FolderCheck> = {},
): FolderCheck => ({ label, state, detail: "", ...extra });

const HEALTHY: FolderCheck[] = [
  line("Repo", "ok"),
  line("Hooks", "ok"),
  line("Cursor", "ok"),
  line("Recording", "ok"),
];

const UNBOUND: FolderCheck[] = [
  line("Repo", "fail", { fix: "harbor bind" }),
  line("Hooks", "ok"),
  line("Cursor", "ok"),
  line("Recording", "ok"),
];

interface Fake {
  folderSetup: ReturnType<typeof vi.fn>;
  setHarborHere: ReturnType<typeof vi.fn>;
  connectAgent: ReturnType<typeof vi.fn>;
  runUpdate: ReturnType<typeof vi.fn>;
  connectProject: ReturnType<typeof vi.fn>;
  addProject: ReturnType<typeof vi.fn>;
  listedProjects: ReturnType<typeof vi.fn>;
}

function install(replies: FolderSetupReply[], listed = [SHOP]): Fake {
  let call = 0;
  const fake: Fake = {
    folderSetup: vi.fn(
      async () => replies[Math.min(call++, replies.length - 1)],
    ),
    setHarborHere: vi.fn(async (_folder: string, on: boolean) => ({
      ok: true,
      on,
    })),
    connectAgent: vi.fn(async () => ({ ok: true })),
    runUpdate: vi.fn(async () => ({ ok: true })),
    connectProject: vi.fn(async () => ({ ok: true, project: SHOP })),
    addProject: vi.fn(async () => ({ ok: true, project: SHOP })),
    listedProjects: vi.fn(async () => listed),
  };
  (window as { harbor?: unknown }).harbor = fake;
  return fake;
}

function draw(node: React.ReactNode): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ul>{node}</ul>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  data.repos = [{ id: "shop", name: "shop", connected: true }];
  data.bindings = [];
  data.spaces = [];
  data.moved = [];
});
afterEach(() => {
  delete (window as { harbor?: unknown }).harbor;
});

describe("the model", () => {
  it("finds the deepest listed project that holds the folder", () => {
    const outer = { id: "a", name: "a", path: "/x" };
    const inner = { id: "b", name: "b", path: "/x/b" };
    expect(projectForFolder("/x/b/src", [outer, inner])?.id).toBe("b");
    expect(projectForFolder("/x/bb", [outer, inner])?.id).toBe("a");
    expect(projectForFolder("/y", [outer])).toBeNull();
  });

  it("reads the agent's line and the recording line", () => {
    expect(agentLink(HEALTHY, "cursor").state).toBe("connected");
    expect(
      agentLink([line("Cursor", "fail", { fix: "harbor init" })], "cursor"),
    ).toEqual({ state: "off", detail: "", fix: "harbor init" });
    expect(agentLink(HEALTHY, "codex").state).toBe("off");
    expect(agentLink(null, "cursor").state).toBe("unknown");
    expect(recordingOn(HEALTHY)).toBe(true);
    expect(recordingOn([line("Recording", "paused")])).toBe(false);
    expect(recordingOn([])).toBeNull();
  });
});

describe("the Thread section's rows", () => {
  it("shows the project, its Space, Harbor on and the agent connected", async () => {
    install([{ ok: true, checks: HEALTHY, guardOn: true }]);
    data.bindings = [
      { id: "b1", originUrl: SHOP.origin, displayName: null, spaceId: "s1" },
    ];
    data.spaces = [
      { id: "s1", name: "Shop" },
      { id: "s2", name: "Side" },
    ];
    draw(<HarborHereRows folder={FOLDER} repo="shop" vendor="cursor" />);
    expect(await screen.findByText("Cursor is connected")).toBeTruthy();
    expect(screen.getByText("On in this project")).toBeTruthy();
    expect(screen.getByText("Shop")).toBeTruthy();
    expect(screen.queryByText("Add to Harbor")).toBeNull();
  });

  it("turns Harbor off in the project with the switch, then rechecks", async () => {
    const fake = install([
      { ok: true, checks: HEALTHY, guardOn: true },
      {
        ok: true,
        checks: [...HEALTHY.slice(0, 3), line("Recording", "paused")],
        guardOn: true,
      },
    ]);
    draw(<HarborHereRows folder={FOLDER} repo="shop" vendor="cursor" />);
    fireEvent.click(await screen.findByRole("switch"));
    await waitFor(() =>
      expect(fake.setHarborHere).toHaveBeenCalledWith(FOLDER, false),
    );
    expect(await screen.findByText("Paused in this project")).toBeTruthy();
  });

  it("offers Turn Harbor on in a listed project where it is off", async () => {
    data.repos = [{ id: "shop", name: "shop", connected: false }];
    const fake = install([{ ok: true, checks: UNBOUND, guardOn: true }]);
    draw(<HarborHereRows folder={FOLDER} repo="shop" vendor="cursor" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Turn Harbor on" }),
    );
    await waitFor(() =>
      expect(fake.connectProject).toHaveBeenCalledWith("shop"),
    );
  });

  it("offers Add to Harbor for a folder no project holds", async () => {
    const fake = install([{ ok: true, checks: UNBOUND, guardOn: true }], []);
    draw(<HarborHereRows folder="/tmp/loose" repo={null} vendor="claude" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add to Harbor" }),
    );
    await waitFor(() => expect(fake.addProject).toHaveBeenCalled());
  });

  it("trusts live harbor status Repo=ok even before the scan lists the project", async () => {
    data.repos = [{ id: "shop", name: "shop", connected: false }];
    const fake = install([{ ok: true, checks: HEALTHY, guardOn: true }], []);
    draw(<HarborHereHint folder={FOLDER} vendor="cursor" />);
    await waitFor(() => expect(fake.folderSetup).toHaveBeenCalled());
    expect(screen.queryByText(/Harbor isn't on in this project/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add to Harbor" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Turn Harbor on" })).toBeNull();
  });

  it("says the guard is off", async () => {
    install([{ ok: true, checks: HEALTHY, guardOn: false }]);
    draw(<HarborHereRows folder={FOLDER} repo="shop" vendor="cursor" />);
    expect(
      await screen.findByText("Off, rules only count commands"),
    ).toBeTruthy();
  });

  it("is the plain project name without the app", () => {
    draw(<HarborHereRows folder={FOLDER} repo="shop" vendor="cursor" />);
    expect(screen.getByText("shop")).toBeTruthy();
    expect(screen.queryByText("Connection")).toBeNull();
  });
});

describe("the line under the box", () => {
  it("says the agent isn't connected, fixes it, and rechecks", async () => {
    const off = [
      ...HEALTHY.slice(0, 2),
      line("Cursor", "fail", { fix: "harbor init" }),
      line("Recording", "ok"),
    ];
    const fake = install([
      { ok: true, checks: off, guardOn: true },
      { ok: true, checks: HEALTHY, guardOn: true },
    ]);
    draw(<HarborHereHint folder={FOLDER} vendor="cursor" />);
    expect(
      await screen.findByText("Harbor isn't connected to Cursor here."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Fix" }));
    await waitFor(() =>
      expect(fake.connectAgent).toHaveBeenCalledWith("cursor"),
    );
    expect(fake.runUpdate).not.toHaveBeenCalled();
    await waitFor(() => expect(fake.folderSetup).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText(/isn't connected/)).toBeNull(),
    );
  });

  it("runs harbor update when that is the fix", async () => {
    const stale = [line("Hooks", "warn", { fix: "harbor update" })];
    const fake = install([{ ok: true, checks: stale, guardOn: true }]);
    draw(<HarborHereHint folder={FOLDER} vendor="claude" />);
    fireEvent.click(await screen.findByRole("button", { name: "Fix" }));
    await waitFor(() => expect(fake.runUpdate).toHaveBeenCalled());
    expect(fake.connectAgent).not.toHaveBeenCalled();
  });

  it("says Harbor is paused in the project", async () => {
    install([
      {
        ok: true,
        checks: [...HEALTHY.slice(0, 3), line("Recording", "paused")],
        guardOn: true,
      },
    ]);
    draw(<HarborHereHint folder={FOLDER} vendor="cursor" />);
    expect(
      await screen.findByText(/Harbor is paused in this project/),
    ).toBeTruthy();
  });
});

describe("a new chat's folder", () => {
  it("offers to add a folder that isn't a Harbor project", async () => {
    install([{ ok: true, checks: UNBOUND, guardOn: true }], []);
    draw(<NewChatFolderOffer folder="/tmp/loose" vendor="claude" />);
    expect(await screen.findByText(/isn't a Harbor project yet/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to Harbor" })).toBeTruthy();
  });

  it("says nothing for a project Harbor is on in", async () => {
    const fake = install([{ ok: true, checks: HEALTHY, guardOn: true }]);
    draw(<NewChatFolderOffer folder={FOLDER} vendor="claude" />);
    await waitFor(() => expect(fake.folderSetup).toHaveBeenCalled());
    expect(screen.queryByText(/isn't a Harbor project yet/)).toBeNull();
  });
});

describe("Antigravity, which harbor init wires", () => {
  const WIRED = [...HEALTHY, line("Antigravity", "ok")];

  it("reads its own line in harbor status, like any agent Harbor wires", () => {
    expect(agentLink(WIRED, "antigravity")).toEqual({ state: "connected" });
    expect(agentLink(HEALTHY, "antigravity")).toEqual({
      state: "off",
      detail: "not set up",
      fix: null,
    });
    expect(agentLink(null, "antigravity")).toEqual({ state: "unknown" });
  });

  it("says nothing more once it is connected", async () => {
    install([{ ok: true, checks: WIRED, guardOn: true }]);
    draw(<HarborHereRows folder={FOLDER} repo="shop" vendor="antigravity" />);
    expect(await screen.findByText("Antigravity is connected")).toBeTruthy();
    expect(screen.queryByText(/isn't in Antigravity/)).toBeNull();
  });

  it("offers the usual Fix when its hooks are missing, connects it and rechecks", async () => {
    const fake = install([
      { ok: true, checks: HEALTHY, guardOn: true },
      { ok: true, checks: WIRED, guardOn: true },
    ]);
    draw(<HarborHereHint folder={FOLDER} vendor="antigravity" />);
    expect(
      await screen.findByText("Harbor isn't connected to Antigravity here."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Fix" }));
    await waitFor(() =>
      expect(fake.connectAgent).toHaveBeenCalledWith("antigravity"),
    );
    await waitFor(() =>
      expect(screen.queryByText(/isn't connected/)).toBeNull(),
    );
  });
});
