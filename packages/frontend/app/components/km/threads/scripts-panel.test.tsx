import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentThread } from "./model";
import {
  applyScriptEvent,
  durationLabel,
  endWords,
  INSERT_EVENT,
  type InsertDetail,
  MAX_LINES,
  outputBlock,
  type ScriptEvent,
  type ScriptRun,
  type ScriptsList,
  type ScriptsListReply,
  sendToChat,
  withInserted,
} from "./scripts-model";
import { ScriptsPanel } from "./scripts-panel";
import { ThreadSidePanel } from "./side-panel";

const FOLDER = "/work/shop";

function run(overrides: Partial<ScriptRun> = {}): ScriptRun {
  return {
    runId: "r1",
    folder: FOLDER,
    name: "test",
    source: "package",
    commandLine: "pnpm run test",
    state: "exited",
    startedAt: 1_000,
    endedAt: 3_500,
    exitCode: 0,
    signal: null,
    error: null,
    lines: ["ok"],
    dropped: 0,
    urls: [],
    ...overrides,
  };
}

const LIST: ScriptsList = {
  folder: FOLDER,
  manager: "pnpm",
  scripts: [
    { name: "dev", source: "package", command: "vite" },
    { name: "test", source: "package", command: "vitest run" },
    { name: "build", source: "make", command: "" },
  ],
  runs: [],
};

describe("the scripts model", () => {
  it("folds start, output and end into the folder's list, and ignores another folder", () => {
    let list: ScriptsList = { ...LIST, runs: [run({ runId: "old" })] };
    list = applyScriptEvent(list, {
      kind: "start",
      run: run({ runId: "r2", state: "running", lines: [], endedAt: null }),
    });
    expect(list.runs.map((each) => each.runId)).toEqual(["r2"]);
    list = applyScriptEvent(list, {
      kind: "output",
      runId: "r2",
      folder: FOLDER,
      lines: ["a", "b"],
      urls: ["http://localhost:3000"],
    });
    list = applyScriptEvent(list, {
      kind: "end",
      runId: "r2",
      folder: FOLDER,
      state: "failed",
      endedAt: 9_000,
      exitCode: 1,
      signal: null,
    });
    expect(list.runs[0]).toMatchObject({
      lines: ["a", "b"],
      urls: ["http://localhost:3000"],
      state: "failed",
      exitCode: 1,
    });
    const other: ScriptEvent = {
      kind: "output",
      runId: "r2",
      folder: "/elsewhere",
      lines: ["x"],
      urls: [],
    };
    expect(applyScriptEvent(list, other)).toBe(list);
  });

  it("keeps the last 5,000 lines and counts the rest", () => {
    const full = {
      ...LIST,
      runs: [run({ lines: Array(MAX_LINES).fill("x") })],
    };
    const next = applyScriptEvent(full, {
      kind: "output",
      runId: "r1",
      folder: FOLDER,
      lines: ["new"],
      urls: [],
    });
    expect(next.runs[0]?.lines).toHaveLength(MAX_LINES);
    expect(next.runs[0]?.lines.at(-1)).toBe("new");
    expect(next.runs[0]?.dropped).toBe(1);
  });

  it("says durations and endings in a few words", () => {
    expect(durationLabel(400)).toBe("0.4s");
    expect(durationLabel(12_300)).toBe("12s");
    expect(durationLabel(185_000)).toBe("3m 05s");
    expect(durationLabel(3_720_000)).toBe("1h 02m");
    expect(endWords(run())).toBe("Done");
    expect(endWords(run({ state: "failed", exitCode: 2 }))).toBe("Exit 2");
    expect(endWords(run({ state: "stopped", exitCode: null }))).toBe("Stopped");
  });

  it("sends the last 60 lines as a fenced block the output cannot close", () => {
    const lines = Array.from({ length: 80 }, (_, at) => `line ${at}`);
    lines[79] = "has ``` inside";
    const block = outputBlock(run({ state: "failed", exitCode: 1, lines }));
    expect(
      block.startsWith(
        "Output of `pnpm run test` (exit code 1, last 60 lines):",
      ),
    ).toBe(true);
    expect(block).toContain("````\nline 20\n");
    expect(block).not.toContain("line 19\n");
    expect(block.trimEnd().endsWith("has ``` inside\n````")).toBe(true);
  });

  it("adds inserted words after the draft, on their own paragraph", () => {
    expect(withInserted("", "block")).toBe("block");
    expect(withInserted("look at this  \n", "block")).toBe(
      "look at this\n\nblock",
    );
  });

  it("hands the words to the open chat by event", () => {
    const heard = vi.fn();
    const listener = (event: Event): void =>
      heard((event as CustomEvent<InsertDetail>).detail);
    window.addEventListener(INSERT_EVENT, listener);
    // Nobody took the words: the sender is told.
    expect(sendToChat("t1", "hello")).toBe(false);
    window.removeEventListener(INSERT_EVENT, listener);
    expect(heard).toHaveBeenCalledWith({ threadId: "t1", text: "hello" });
  });

  it("is told the words were taken when the open chat cancels the event", () => {
    const take = (event: Event): void => event.preventDefault();
    window.addEventListener(INSERT_EVENT, take);
    expect(sendToChat("t1", "hello")).toBe(true);
    window.removeEventListener(INSERT_EVENT, take);
  });
});

interface FakeBridge {
  listScripts: ReturnType<typeof vi.fn>;
  runScript: ReturnType<typeof vi.fn>;
  stopScript: ReturnType<typeof vi.fn>;
  clearScriptRun: ReturnType<typeof vi.fn>;
  openScriptUrl: ReturnType<typeof vi.fn>;
  onScriptEvent: (listener: (event: ScriptEvent) => void) => () => void;
  emit: (event: ScriptEvent) => void;
}

function installBridge(runs: ScriptRun[] = []): FakeBridge {
  const listeners = new Set<(event: ScriptEvent) => void>();
  const bridge: FakeBridge = {
    listScripts: vi.fn(
      async (): Promise<ScriptsListReply> => ({
        ok: true,
        ...LIST,
        scripts: [...LIST.scripts],
        runs,
      }),
    ),
    runScript: vi.fn(async (request: { name: string }) => {
      const started = run({
        runId: `run-${request.name}`,
        name: request.name,
        commandLine: `pnpm run ${request.name}`,
        state: "running",
        endedAt: null,
        exitCode: null,
        lines: [],
        startedAt: Date.now(),
      });
      act(() => bridge.emit({ kind: "start", run: started }));
      return { ok: true, run: started };
    }),
    stopScript: vi.fn(async () => ({ ok: true })),
    clearScriptRun: vi.fn(async () => ({ ok: true })),
    openScriptUrl: vi.fn(async () => ({ ok: true })),
    onScriptEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
  };
  (window as { harbor?: unknown }).harbor = bridge;
  return bridge;
}

function renderPanel(onSendToChat?: (text: string) => boolean): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ScriptsPanel cwd={FOLDER} onSendToChat={onSendToChat} />
    </QueryClientProvider>,
  );
}

describe("the Scripts panel", () => {
  afterEach(() => {
    delete (window as { harbor?: unknown }).harbor;
  });

  it("says to open the app in a plain browser", () => {
    renderPanel();
    expect(screen.getByText("Scripts are not available")).toBeInTheDocument();
    expect(
      screen.getByText("Open the Harbor app to run this folder's scripts."),
    ).toBeInTheDocument();
  });

  it("lists package scripts with the manager and Makefile targets apart", async () => {
    const bridge = installBridge();
    renderPanel();
    await screen.findByText("3 scripts");
    expect(bridge.listScripts).toHaveBeenCalledWith({ folder: FOLDER });
    expect(screen.getByText("with pnpm")).toBeInTheDocument();
    const pkg = screen.getByRole("region", { name: "This folder" });
    expect(within(pkg).getByText("dev")).toBeInTheDocument();
    expect(within(pkg).getByText("vitest run")).toBeInTheDocument();
    const make = screen.getByRole("region", { name: "Makefile" });
    expect(
      within(make).getByRole("button", { name: "Run build" }),
    ).toBeInTheDocument();
  });

  it("says when the folder has no scripts", async () => {
    const bridge = installBridge();
    bridge.listScripts.mockResolvedValue({
      ok: true,
      folder: FOLDER,
      manager: null,
      scripts: [],
      runs: [],
    });
    renderPanel();
    expect(await screen.findByText("No scripts here")).toBeInTheDocument();
  });

  it("runs a script, streams its output, links its address and stops it", async () => {
    const bridge = installBridge();
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Run dev" }));
    await waitFor(() =>
      expect(bridge.runScript).toHaveBeenCalledWith({
        folder: FOLDER,
        name: "dev",
        source: "package",
      }),
    );
    const output = await screen.findByLabelText("Output of pnpm run dev");
    expect(output).toHaveTextContent("Waiting for output");
    expect(screen.getByText(", 1 running")).toBeInTheDocument();
    act(() =>
      bridge.emit({
        kind: "output",
        runId: "run-dev",
        folder: FOLDER,
        lines: ["VITE ready", "Local: http://localhost:5173/"],
        urls: ["http://localhost:5173/"],
      }),
    );
    // The query cache tells the page on the next tick.
    await waitFor(() => expect(output).toHaveTextContent("VITE ready"));
    fireEvent.click(screen.getByRole("button", { name: /localhost:5173/ }));
    expect(bridge.openScriptUrl).toHaveBeenCalledWith("http://localhost:5173/");
    // Running: no send yet.
    expect(screen.queryByText("Send output to chat")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Stop dev" }));
    expect(bridge.stopScript).toHaveBeenCalledWith("run-dev");
    act(() =>
      bridge.emit({
        kind: "end",
        runId: "run-dev",
        folder: FOLDER,
        state: "stopped",
        endedAt: Date.now(),
        exitCode: null,
        signal: "SIGTERM",
      }),
    );
    expect(await screen.findByText("Stopped")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run dev" })).toBeInTheDocument();
  });

  it("shows a failed run's exit code and sends its last lines to the chat", async () => {
    installBridge([
      run({
        state: "failed",
        exitCode: 1,
        lines: ["FAIL cart.test.ts", "expected 2, got 3"],
      }),
    ]);
    const onSend = vi.fn((_text: string) => true);
    renderPanel(onSend);
    const toggle = await screen.findByRole("button", { expanded: false });
    expect(screen.getByText("Exit 1")).toHaveClass("text-status-danger");
    fireEvent.click(toggle);
    expect(screen.getByLabelText("Output of pnpm run test")).toHaveTextContent(
      "expected 2, got 3",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Send output to chat" }),
    );
    expect(onSend).toHaveBeenCalledTimes(1);
    const text = onSend.mock.calls[0]?.[0] as string;
    expect(text).toContain("Output of `pnpm run test` (exit code 1):");
    expect(text).toContain("```\nFAIL cart.test.ts\nexpected 2, got 3\n```");
    expect(screen.getByText("Added to the box")).toBeInTheDocument();
  });

  it("says so when the chat's box is locked and did not take the output", async () => {
    installBridge([run({ state: "failed", exitCode: 1, lines: ["boom"] })]);
    renderPanel(() => false);
    fireEvent.click(await screen.findByRole("button", { expanded: false }));
    fireEvent.click(
      screen.getByRole("button", { name: "Send output to chat" }),
    );
    expect(screen.getByText("Box is locked, not added")).toBeInTheDocument();
    expect(screen.queryByText("Added to the box")).toBeNull();
  });

  it("says why a run was turned away", async () => {
    const bridge = installBridge();
    bridge.runScript.mockResolvedValue({
      ok: false,
      error: "dev is already running here. Stop it first.",
    });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Run dev" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "already running",
    );
  });

  it("clears a finished run", async () => {
    const bridge = installBridge([run()]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { expanded: false }));
    bridge.listScripts.mockResolvedValue({
      ok: true,
      ...LIST,
      scripts: [...LIST.scripts],
      runs: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(bridge.clearScriptRun).toHaveBeenCalledWith("r1");
    await waitFor(() =>
      expect(screen.queryByText("Done")).not.toBeInTheDocument(),
    );
  });
});

/** A monorepo: the root's scripts, two workspace packages and a Makefile, 11 in all. */
const MONO: ScriptsList = {
  folder: FOLDER,
  manager: "npm",
  scripts: [
    {
      name: "lint",
      source: "package",
      where: "",
      pkg: "shop",
      command: "eslint .",
    },
    {
      name: "test",
      source: "package",
      where: "",
      pkg: "shop",
      command: "turbo run test --filter=...[origin/main] --concurrency=4",
    },
    {
      name: "dev",
      source: "package",
      where: "packages/web",
      pkg: "@shop/web",
      command: "vite",
    },
    {
      name: "build",
      source: "package",
      where: "packages/web",
      pkg: "@shop/web",
      command: "vite build",
    },
    {
      name: "preview",
      source: "package",
      where: "packages/web",
      pkg: "@shop/web",
      command: "vite preview",
    },
    {
      name: "dev",
      source: "package",
      where: "packages/api",
      pkg: "@shop/api",
      command: "tsx watch src/server.ts",
    },
    {
      name: "test",
      source: "package",
      where: "packages/api",
      pkg: "@shop/api",
      command: "vitest run",
    },
    {
      name: "migrate",
      source: "package",
      where: "packages/api",
      pkg: "@shop/api",
      command: "drizzle-kit migrate",
    },
    {
      name: "seed",
      source: "package",
      where: "packages/api",
      pkg: "@shop/api",
      command: "tsx seed.ts",
    },
    { name: "all", source: "make", where: "", pkg: null, command: "" },
    { name: "clean", source: "make", where: "", pkg: null, command: "" },
  ],
  runs: [],
};

describe("the Scripts panel in a monorepo", () => {
  afterEach(() => {
    delete (window as { harbor?: unknown }).harbor;
  });

  it("groups by package: the root first, then packages by name, then the Makefile", async () => {
    const bridge = installBridge();
    bridge.listScripts.mockResolvedValue({ ok: true, ...MONO });
    renderPanel();
    await screen.findByText("11 scripts");
    const heads = screen
      .getAllByRole("region")
      .map((each) => each.getAttribute("aria-label"));
    expect(heads).toEqual(["shop", "@shop/api", "@shop/web", "Makefile"]);
    const api = screen.getByRole("region", { name: "@shop/api" });
    expect(api).toHaveTextContent("packages/api");
    // Two packages may share a script name: each is its own row.
    expect(within(api).getByRole("button", { name: "Run dev" })).toBeTruthy();
    const web = screen.getByRole("region", { name: "@shop/web" });
    expect(within(web).getByRole("button", { name: "Run dev" })).toBeTruthy();
    // The whole command is on hover; the name leads.
    const long = MONO.scripts[1]?.command ?? "";
    expect(screen.getByTitle(`test: ${long}`)).toBeTruthy();
    // A group folds.
    fireEvent.click(within(api).getByRole("button", { name: /@shop\/api/ }));
    expect(within(api).queryByRole("button", { name: "Run dev" })).toBeNull();
  });

  it("runs a package's script with its folder, and the root's with none", async () => {
    const bridge = installBridge();
    bridge.listScripts.mockResolvedValue({ ok: true, ...MONO });
    renderPanel();
    const web = await screen.findByRole("region", { name: "@shop/web" });
    fireEvent.click(within(web).getByRole("button", { name: "Run build" }));
    await waitFor(() =>
      expect(bridge.runScript).toHaveBeenCalledWith({
        folder: FOLDER,
        name: "build",
        source: "package",
        where: "packages/web",
      }),
    );
    const root = screen.getByRole("region", { name: "shop" });
    fireEvent.click(within(root).getByRole("button", { name: "Run lint" }));
    await waitFor(() =>
      expect(bridge.runScript).toHaveBeenLastCalledWith({
        folder: FOLDER,
        name: "lint",
        source: "package",
      }),
    );
  });

  it("filters by name, command or package once there are more than eight", async () => {
    const bridge = installBridge();
    bridge.listScripts.mockResolvedValue({ ok: true, ...MONO });
    renderPanel();
    const filter = await screen.findByRole("searchbox", {
      name: "Filter scripts",
    });
    fireEvent.change(filter, { target: { value: "api dev" } });
    expect(
      screen
        .getAllByRole("region")
        .map((each) => each.getAttribute("aria-label")),
    ).toEqual(["@shop/api"]);
    expect(screen.getAllByRole("button", { name: /^Run / })).toHaveLength(1);
    fireEvent.change(filter, { target: { value: "drizzle" } });
    expect(screen.getByText("migrate")).toBeTruthy();
    fireEvent.change(filter, { target: { value: "nothing like it" } });
    expect(screen.getByText(/No script matches/)).toBeTruthy();
  });

  it("has no filter box with eight scripts or fewer", async () => {
    installBridge();
    renderPanel();
    await screen.findByText("3 scripts");
    expect(screen.queryByRole("searchbox")).toBeNull();
  });
});

describe("the Scripts tab", () => {
  afterEach(() => {
    delete (window as { harbor?: unknown }).harbor;
  });

  const THREAD: AgentThread = {
    id: "t1",
    vendor: "claude",
    originUrl: null,
    repo: "shop",
    branch: "main",
    cwd: FOLDER,
    at: "2026-12-10T11:10:00.000Z",
    prompts: [{ text: "fix the cart", at: "2026-12-10T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
  };

  it("comes after Changes and shows the folder's scripts", async () => {
    installBridge();
    const onTab = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ThreadSidePanel
          thread={THREAD}
          tab="scripts"
          onTab={onTab}
          running={false}
        />
      </QueryClientProvider>,
    );
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(tabs.slice(-2)).toEqual(["Scripts", "PR"]);
    expect(screen.getByRole("tab", { name: "Scripts" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByText("3 scripts")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Scripts" }), {
      key: "ArrowRight",
    });
    expect(onTab).toHaveBeenCalledWith("pr");
  });
});
