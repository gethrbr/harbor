// First look: five steps over the whole window (welcome, check setup, read
// this Mac, choose projects, the report). Someone who used Harbor before sees
// the setup check and the report. The report waits for this Mac's scan, and
// First look is marked seen only after the report has shown a real scan. No
// step needs an AI key.
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useFirstLookSeen } from "@/components/km/first-look-seen";
import type { ScanState } from "@/components/km/launch-scan";
import { KM_PATHS } from "@/components/km/paths";
import type { SetupReport } from "@/components/km/setup-checks";
import { fakeApi, fixtures, renderAt } from "@/components/km/test-kit";
import type {
  Finding,
  HarborBridge,
  KnowledgeItemView,
  KnowledgeSummary,
  SkillView,
} from "@/lib/api/knowledge-contract";

import FirstOpenRoute, {
  firstOpenPhase,
  readCount,
  readLine,
  stepsFor,
} from "./first-open";

const hoisted = vi.hoisted(() => ({ api: null as unknown }));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
  },
}));

// Reduced motion: every step and line is there at once.
vi.mock("framer-motion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("framer-motion")>()),
  useReducedMotion: () => true,
}));

/** The fake server, with some answers changed for one test. */
function withAnswers(answers: {
  summary?: (summary: KnowledgeSummary) => KnowledgeSummary;
  items?: (items: KnowledgeItemView[]) => KnowledgeItemView[];
  findings?: (list: Finding[]) => Finding[];
  health?: unknown;
}): Api {
  const fake = fakeApi({ findings: answers.findings });
  const wrapped: Api = {
    ...fake,
    get: async (url, config) => {
      if (url === "/health" && answers.health !== undefined) {
        fake.calls.push({ method: "get", url });
        return { data: answers.health };
      }
      const answer = await fake.get(url, config);
      if (url === "/knowledge/summary" && answers.summary) {
        return { data: answers.summary(answer.data as KnowledgeSummary) };
      }
      if (url === "/knowledge/items" && answers.items) {
        return { data: answers.items(answer.data as KnowledgeItemView[]) };
      }
      return answer;
    },
  };
  hoisted.api = wrapped;
  return wrapped;
}

/** Answers `GET /summary` with no scan yet (`takenAt` null) until `scanned` is called. */
function withoutScanYet(): { scanned: () => void } {
  let taken = false;
  withAnswers({
    summary: (summary) => (taken ? summary : { ...summary, takenAt: null }),
  });
  return {
    scanned: () => {
      taken = true;
    },
  };
}

type ScanListener = (state: ScanState) => void;

const AGENTS_OK: SetupReport["checks"] & object = [
  { label: "Version", state: "ok", detail: "0.7.7" },
  { label: "Local app", state: "ok", detail: "answering" },
  { label: "Hooks", state: "ok", detail: "12 hooks installed" },
  { label: "Codex", state: "ok", detail: "7 hooks installed, 7 trusted" },
  { label: "Cursor", state: "ok", detail: "15 hooks installed" },
  { label: "Copilot", state: "ok", detail: "7 hooks installed" },
];

const SETUP_OK: SetupReport = {
  cli: { found: true, version: "0.7.7" },
  node: "22.12.0",
  checks: AGENTS_OK,
  error: null,
};

/** Claude Code's hooks are from an older Harbor. */
const SETUP_STALE: SetupReport = {
  ...SETUP_OK,
  checks: [
    ...AGENTS_OK.filter((c) => c.label !== "Hooks"),
    {
      label: "Hooks",
      state: "warn",
      detail: "installed hooks do not match this CLI",
      fix: "harbor update",
    },
  ],
};

const ALL_CALLS = [
  "scanNow",
  "listedProjects",
  "openProject",
  "hideProject",
  "showProject",
  "hiddenProjects",
  "addProject",
  "connectProject",
  "capabilities",
  "doctor",
  "runUpdate",
];

type ConnectAnswer =
  | { ok: true; project: { id: string; name: string; path: string } }
  | { ok: false; error: string };

/** A Harbor app bridge whose scan and setup check the test drives. */
function installBridge({
  setup = [SETUP_OK],
  capabilities = ALL_CALLS,
  scan = { seq: 1, state: "reading" },
  connect = async (id: string): Promise<ConnectAnswer> => ({
    ok: true,
    project: { id, name: id, path: `/Users/me/code/${id}` },
  }),
}: {
  /** doctor's answers, in order; the last repeats. */
  setup?: SetupReport[];
  capabilities?: string[];
  scan?: ScanState;
  connect?: (id: string) => Promise<ConnectAnswer>;
} = {}) {
  const listeners = new Set<ScanListener>();
  const scanNow = vi.fn(async (): Promise<void> => undefined);
  let asked = 0;
  const doctor = vi.fn(
    async (): Promise<SetupReport> =>
      setup[Math.min(asked++, setup.length - 1)]!,
  );
  const runUpdate = vi.fn(async () => ({ ok: true as const }));
  const connectProject = vi.fn(connect);
  const hideProject = vi.fn(async (_id: string) => ({ ok: true as const }));
  const bridge = {
    scanNow,
    applyChanges: async () => ({ ok: true }),
    undo: async () => ({ ok: true }),
    openPath: () => undefined,
    onScan: (listener: ScanListener) => {
      listeners.add(listener);
      listener(scan);
      return () => {
        listeners.delete(listener);
      };
    },
    doctor,
    runUpdate,
    connectProject,
    hideProject,
    showProject: async () => ({ ok: true as const }),
    addProject: async () => ({ ok: false as const, cancelled: true as const }),
    listedProjects: async () => [
      { id: "shop-web", name: "shop-web", path: "/Users/me/code/shop-web" },
      { id: "shop-api", name: "shop-api", path: "/Users/me/code/shop-api" },
      { id: "docs", name: "docs", path: "/Users/me/docs" },
    ],
    openProject: () => undefined,
    hiddenProjects: async () => ({ ok: true as const, projects: [] }),
    capabilities: async () => capabilities,
  } satisfies HarborBridge & Record<string, unknown>;
  window.harbor = bridge;
  return {
    emit: (state: ScanState) =>
      act(() => {
        listeners.forEach((listener) => listener(state));
      }),
    scanNow,
    doctor,
    runUpdate,
    connectProject,
    hideProject,
  };
}

function Where(): React.ReactElement {
  const location = useLocation();
  return <p data-testid="where">{`${location.pathname}${location.search}`}</p>;
}

function open(path = "/first-open"): void {
  renderAt(path, [
    { path: "/first-open", element: <FirstOpenRoute /> },
    // Needs you leads Overview now; KM_PATHS.needs names where it is.
    { path: KM_PATHS.needs, element: <Where /> },
    { path: "/memory", element: <Where /> },
    { path: KM_PATHS.instructions, element: <Where /> },
  ]);
}

const WELCOME = "One memory for all your AI agents.";
const REPORT = "Here is what your agents load, and what goes wrong";
const READING = "Reading what your agents know on this computer";
const PROJECTS = "Choose what Harbor looks after";
const SETUP = /setup|ready/i;

const NEEDS_YOU = new RegExp(`^${KM_PATHS.needs}$`);

const seen = (): boolean => useFirstLookSeen.getState().seen;

/** Press the current step's button and wait for the next step's heading. */
async function press(button: string, next: string | RegExp): Promise<void> {
  const target = await screen.findByRole("button", { name: button });
  await waitFor(() => expect(target).toBeEnabled());
  fireEvent.click(target);
  await screen.findByRole("heading", { name: next });
}

/** Welcome to the report, every step on the way. */
async function walkToReport(): Promise<void> {
  await screen.findByRole("heading", { name: WELCOME });
  await press("Get started", SETUP);
  await press("Continue", /^Harbor read|Reading/);
  await press("Continue", PROJECTS);
  await press(
    "Continue",
    /goes wrong|^Here is what your agents load$|no rules files yet/,
  );
}

beforeEach(() => {
  hoisted.api = fakeApi();
  window.localStorage.clear();
  useFirstLookSeen.setState({ seen: false });
});

afterEach(() => {
  delete window.harbor;
});

describe("First look, start to end", () => {
  it("walks the five steps to the report, most harmful first, and marks itself seen", async () => {
    open();
    expect(
      await screen.findByRole("heading", { name: WELCOME }),
    ).toBeInTheDocument();
    expect(seen()).toBe(false);
    await walkToReport();
    expect(screen.getByRole("heading", { name: REPORT })).toBeInTheDocument();
    // The 170 items, with each installed skill once however many agents list it.
    expect(
      screen.getByText(
        "Harbor read 169 rules, memories and skills from Claude Code, Codex, Cursor and Copilot, and 312 past chats. Nothing left this computer.",
      ),
    ).toBeInTheDocument();
    const lines = screen
      .getAllByRole("listitem")
      .map((li) => li.textContent ?? "");
    expect(lines[0]).toMatch(/^Your agents broke your own rules 4 times/);
    expect(lines[1]).toMatch(
      /^About 6,000 words read before every Claude Code message/,
    );
    expect(lines[2]).toMatch(/^1 rule written twice/);
    expect(document.body.textContent).not.toMatch(/—/);
    expect(seen()).toBe(true);
    expect(window.localStorage.getItem("harbor.km.first-look-seen")).toBe("1");
  });

  it("opens each line's fix in Needs you", async () => {
    open();
    await walkToReport();
    fireEvent.click(screen.getByRole("button", { name: "Keep one copy" }));
    expect(screen.getByTestId("where")).toHaveTextContent(
      `${KM_PATHS.needs}?finding=double-pnpm`,
    );
  });

  it("has one primary, Open Harbor, and Enter lands on Needs you", async () => {
    open();
    await walkToReport();
    expect(
      screen.queryByRole("button", { name: /Fix the first one/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Each fix shows you the change first. Undo any time in Changes.",
      ),
    ).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(screen.getByTestId("where")).toHaveTextContent(NEEDS_YOU);
  });

  it("Open Harbor, clicked, lands on Needs you", async () => {
    open();
    await walkToReport();
    fireEvent.click(screen.getByRole("button", { name: "Open Harbor" }));
    expect(screen.getByTestId("where")).toHaveTextContent(NEEDS_YOU);
  });

  it("on a thin Mac, with nothing broken and no corrections, still reports what agents load", async () => {
    withAnswers({
      findings: (list) => list.filter((f) => f.kind === "share"),
      items: (items) => items.filter((i) => i.memoryType !== "feedback"),
    });
    open();
    await walkToReport();
    expect(
      screen.getByRole("heading", { name: "Here is what your agents load" }),
    ).toBeInTheDocument();
    const weight = document.querySelector('[data-line="weight"]');
    expect(weight).toHaveTextContent(/About [\d,]+ words read before every/);
    const inventory = document.querySelector('[data-line="inventory"]');
    expect(inventory).toHaveTextContent(
      /[\d,]+ rules in [\d,]+ files, read by/,
    );
    // Never a count of 0 broken runs.
    expect(screen.queryByText(/broke/)).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/\b0 times/);
    fireEvent.click(
      within(inventory as HTMLElement).getByRole("button", {
        name: "See them",
      }),
    );
    expect(screen.getByTestId("where")).toHaveTextContent(
      KM_PATHS.instructions,
    );
  });

  it("with no rules file at all, says so calmly and gives one next step", async () => {
    withAnswers({
      findings: () => [],
      items: (items) =>
        items.filter(
          (i) =>
            (i.source.kind === "claude-memory" || i.source.kind === "skill") &&
            i.memoryType !== "feedback",
        ),
    });
    open();
    await walkToReport();
    expect(
      screen.getByRole("heading", {
        name: "Your agents have no rules files yet",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Write a rule" }),
    ).toBeInTheDocument();
    expect(document.querySelector('[data-line="inventory"]')).toBeNull();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(screen.getByTestId("where")).toHaveTextContent(NEEDS_YOU);
  });

  it("Enter moves to the next step, and Back returns", async () => {
    open();
    await screen.findByRole("heading", { name: WELCOME });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(
      await screen.findByRole("heading", { name: SETUP }),
    ).toBeInTheDocument();
    await press("Back", WELCOME);
  });
});

describe("someone who used Harbor before", () => {
  const upgrader = (summary: KnowledgeSummary): KnowledgeSummary => ({
    ...summary,
    repos: summary.repos.map((r, i) => ({ ...r, connected: i === 0 })),
  });

  it("sees the setup check, then the report, once", async () => {
    withAnswers({ summary: upgrader });
    installBridge({ scan: { seq: 2, state: "done", agents: { claude: 9 } } });
    open();
    expect(
      await screen.findByRole("heading", { name: SETUP }),
    ).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuemax",
      "2",
    );
    await press("Continue", REPORT);
    expect(seen()).toBe(true);
  });

  it("Run setup again shows all five", async () => {
    withAnswers({ summary: upgrader });
    open("/first-open?again=1");
    expect(
      await screen.findByRole("heading", { name: WELCOME }),
    ).toBeInTheDocument();
  });

  it("chooses the steps from whether a project is connected", () => {
    const summary = fixtures.summary("multi");
    expect(stepsFor(summary, false)).toHaveLength(5);
    expect(stepsFor(upgrader(summary), false)).toEqual(["setup", "report"]);
    expect(stepsFor(upgrader(summary), true)).toHaveLength(5);
    expect(stepsFor(null, false)).toHaveLength(5);
  });
});

describe("check setup", () => {
  async function toSetup(): Promise<void> {
    open();
    await screen.findByRole("heading", { name: WELCOME });
    fireEvent.click(screen.getByRole("button", { name: "Get started" }));
  }

  it("shows each part as it is, and says when everything is ready", async () => {
    installBridge();
    await toSetup();
    expect(
      await screen.findByRole("heading", { name: "Your setup is ready" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Version 0.7.7, the latest")).toBeInTheDocument();
    expect(
      screen.getByText("Version 22.12.0. Harbor needs 22.12 or newer."),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Found and set up")).toHaveLength(4);
    expect(screen.getByText("Everything is ready.")).toBeInTheDocument();
  });

  it("turns a part that needs you amber with one fix, and Update the link runs harbor update", async () => {
    const app = installBridge({ setup: [SETUP_STALE, SETUP_OK] });
    await toSetup();
    expect(
      await screen.findByRole("heading", { name: "Almost ready" }),
    ).toBeInTheDocument();
    const claude = document.querySelector<HTMLElement>('[data-row="claude"]')!;
    expect(claude).toHaveTextContent(
      "Found. Its link to Harbor is from an older Harbor, so its blocked commands may not be stopped.",
    );
    expect(within(claude).getByText("harbor update")).toBeInTheDocument();
    expect(
      screen.getByText(
        "1 thing needs you. Harbor still reads this computer without it.",
      ),
    ).toBeInTheDocument();
    // Continue is never blocked.
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Update the link" }));
    expect(
      await screen.findByRole("heading", { name: "Your setup is ready" }),
    ).toBeInTheDocument();
    expect(app.runUpdate).toHaveBeenCalledOnce();
    expect(app.doctor).toHaveBeenCalledTimes(2);
  });

  it("says when the harbor command or Node is missing, with the way out", async () => {
    installBridge({
      setup: [
        {
          cli: { found: false, version: null },
          node: "20.11.0",
          checks: null,
          error:
            "Harbor could not find the harbor command on this computer. Run harbor app once from your terminal, so the app learns where it is.",
        },
      ],
    });
    await toSetup();
    expect(
      await screen.findByText(
        "Not found on this computer. The app works, but your terminal cannot run harbor.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("npm install -g harborloop")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Version 20.11.0 is too old. Harbor needs 22.12 or newer, from nodejs.org.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/could not find the harbor command/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  it("on an app older than this page, says to restart and moves on", async () => {
    const app = installBridge({ capabilities: ["scanNow", "capabilities"] });
    await toSetup();
    expect(
      await screen.findByText(
        "Restart Harbor to get this. It was added in this update.",
      ),
    ).toBeInTheDocument();
    expect(app.doctor).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  it("in a plain browser, says it needs the desktop app", async () => {
    await toSetup();
    expect(
      await screen.findByText(
        /Checking the setup needs the Harbor desktop app/,
      ),
    ).toBeInTheDocument();
  });
});

describe("reading this Mac", () => {
  it("in a plain browser, reads until a scan exists, then counts", async () => {
    const server = withoutScanYet();
    open();
    await screen.findByRole("heading", { name: WELCOME });
    await press("Get started", SETUP);
    await press("Continue", READING);
    expect(
      screen.getByText("Only reads. Nothing leaves this computer."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(seen()).toBe(false);
    server.scanned();
    expect(
      await screen.findByRole(
        "heading",
        { name: "Harbor read 169 rules, memories and skills" },
        { timeout: 4000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    // Seen only once the report shows.
    expect(seen()).toBe(false);
  });

  it("in the app, waits for the launch scan even when an older scan exists", async () => {
    const app = installBridge();
    open();
    await screen.findByRole("heading", { name: WELCOME });
    await press("Get started", SETUP);
    await press("Continue", READING);
    await waitFor(() =>
      expect(api().calls.some((c) => c.url === "/knowledge/findings")).toBe(
        true,
      ),
    );
    const before = api().calls.length;
    app.emit({ seq: 2, state: "done", agents: { claude: 120, codex: 40 } });
    expect(
      await screen.findByRole("heading", {
        name: "Harbor read 169 rules, memories and skills",
      }),
    ).toBeInTheDocument();
    // The counts are the finished scan's.
    expect(screen.getByText("120")).toBeInTheDocument();
    expect(screen.getByText("40")).toBeInTheDocument();
    // An agent the scan found nothing for gets a grey dash, not a tick.
    const cursor = document.querySelector<HTMLElement>(
      '[data-agent="cursor"]',
    )!;
    await waitFor(() =>
      expect(cursor.querySelector('[data-state="none"]')).not.toBeNull(),
    );
    expect(cursor).toHaveTextContent("nothing found");
    expect(
      document.querySelector('[data-agent="claude"] [data-state="ok"]'),
    ).not.toBeNull();
    // Past chats say their unit, once, with the days.
    const chats = document.querySelector<HTMLElement>('[data-agent="chats"]')!;
    expect(chats).toHaveTextContent("312 chats");
    expect(chats).toHaveTextContent("the last 30 days");
    // "rules, memories and skills" is said once, in the head, not on every row.
    expect(screen.queryAllByText("rules, memories and skills")).toHaveLength(0);
    // Its data was fetched again.
    expect(
      api()
        .calls.slice(before)
        .some((c) => c.url === "/knowledge/findings"),
    ).toBe(true);
    await press("Continue", PROJECTS);
    await press("Continue", REPORT);
    expect(seen()).toBe(true);
    // A later rescan does not take the report away.
    app.emit({ seq: 3, state: "reading" });
    expect(screen.getByRole("heading", { name: REPORT })).toBeInTheDocument();
  });

  it("in the app, says when the scan failed with no scan to show, and tries again", async () => {
    withoutScanYet();
    const app = installBridge();
    open();
    await screen.findByRole("heading", { name: WELCOME });
    await press("Get started", SETUP);
    await press("Continue", READING);
    app.emit({
      seq: 2,
      state: "failed",
      error: "The scan took more than 5 minutes and was stopped.",
    });
    expect(
      await screen.findByRole("heading", {
        name: "Harbor could not finish reading this computer",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("The scan took more than 5 minutes and was stopped."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(app.scanNow).toHaveBeenCalledOnce();
    expect(seen()).toBe(false);
    app.emit({ seq: 3, state: "reading" });
    expect(
      await screen.findByRole("heading", { name: READING }),
    ).toBeInTheDocument();
  });

  it("in the app, with an older scan, a failed scan still shows that scan", async () => {
    installBridge({
      scan: {
        seq: 2,
        state: "failed",
        error: "Restart Harbor to get this. It was added in this update.",
      },
    });
    open();
    await walkToReport();
    expect(screen.getByRole("heading", { name: REPORT })).toBeInTheDocument();
    expect(seen()).toBe(true);
  });
});

describe("choose what Harbor looks after", () => {
  async function toProjects(): Promise<void> {
    open();
    await screen.findByRole("heading", { name: WELCOME });
    await press("Get started", SETUP);
    await press("Continue", /^Harbor read|Reading/);
    await press("Continue", PROJECTS);
  }

  it("lists Every project and each project found, and connects one with harbor bind", async () => {
    const app = installBridge({
      scan: { seq: 2, state: "done", agents: { claude: 9 } },
    });
    await toProjects();
    expect(screen.getByText("Every project")).toBeInTheDocument();
    expect(screen.getByText("Always on")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Harbor on adds blocked commands, recall and what agents learn in this project. Nothing is added to the project's own files.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Turn Harbor on in all 3" }),
    ).toBeInTheDocument();
    const row = document.querySelector<HTMLElement>(
      '[data-project="shop-api"]',
    )!;
    expect(row).toHaveTextContent("Harbor off");
    fireEvent.click(
      within(row).getByRole("button", { name: "Turn Harbor on" }),
    );
    await waitFor(() =>
      expect(
        within(row).queryByRole("button", { name: "Turn Harbor on" }),
      ).not.toBeInTheDocument(),
    );
    expect(row).toHaveTextContent("Harbor on");
    expect(row).not.toHaveTextContent("Harbor off");
    expect(app.connectProject).toHaveBeenCalledWith("shop-api");
  });

  it("with several Spaces, gives the line to pick one in Terminal", async () => {
    installBridge({
      scan: { seq: 2, state: "done", agents: { claude: 9 } },
      connect: async () => ({
        ok: false,
        error:
          "Harbor has more than one Space, so it needs to know which one docs belongs to. Open a terminal in docs and run harbor bind to pick it.",
      }),
    });
    await toProjects();
    const row = document.querySelector<HTMLElement>('[data-project="docs"]')!;
    fireEvent.click(
      within(row).getByRole("button", { name: "Turn Harbor on" }),
    );
    expect(
      await within(row).findByText(
        /Harbor has more than one Space, so it needs to know which one docs belongs to/,
      ),
    ).toBeInTheDocument();
    expect(
      await within(row).findByText("cd ~/docs && harbor bind"),
    ).toBeInTheDocument();
  });

  it("hides a project with its switch, and keeps the row to turn it back on", async () => {
    const app = installBridge({
      scan: { seq: 2, state: "done", agents: { claude: 9 } },
    });
    await toProjects();
    const toggle = await screen.findByRole("switch", {
      name: "Show shop-web in Harbor",
    });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(app.hideProject).toHaveBeenCalledWith("shop-web"),
    );
    expect(
      document.querySelector('[data-project="shop-web"]'),
    ).toHaveTextContent("Hidden");
  });
});

describe("the line about corrections", () => {
  const corrections =
    (n: number) =>
    (items: KnowledgeItemView[]): KnowledgeItemView[] =>
      items.map((item, i) =>
        i < n
          ? { ...item, memoryType: "feedback", loadedBy: ["claude"] }
          : item,
      );

  it("counts the corrections only Claude has, and opens them in Memory", async () => {
    withAnswers({ items: corrections(3) });
    open();
    await walkToReport();
    expect(
      screen.getByText(
        "You corrected Claude 3 times. Codex, Cursor and Copilot never saw these.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Give them to every agent" }),
    );
    expect(screen.getByTestId("where")).toHaveTextContent(
      "/memory?note=feedback",
    );
  });

  it("with none, and an agent connected, says what Harbor does with the next one", async () => {
    installBridge({ scan: { seq: 2, state: "done", agents: { claude: 9 } } });
    open();
    await walkToReport();
    expect(
      screen.getByText(
        "When you correct an agent, Harbor keeps it and gives it to the others.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Give them to every agent" }),
    ).not.toBeInTheDocument();
  });

  it("with none, and no agent connected, says nothing", async () => {
    open();
    await walkToReport();
    expect(screen.queryByText(/You corrected Claude/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/When you correct an agent/),
    ).not.toBeInTheDocument();
  });
});

describe("with no AI key", () => {
  it("every step works and none mentions a key", async () => {
    // The server has no key, so it cannot draft (`/health`).
    withAnswers({ health: { status: "ok", guardrailDrafts: false } });
    const app = installBridge({
      setup: [
        {
          ...SETUP_OK,
          checks: [
            ...AGENTS_OK,
            {
              label: "AI key",
              state: "ok",
              detail: "none; your agent does the checks",
            },
          ],
        },
      ],
      scan: { seq: 2, state: "done", agents: { claude: 120 } },
    });
    open();
    const noKey = (): void =>
      expect(document.body.textContent ?? "").not.toMatch(/\bkeys?\b/i);
    await screen.findByRole("heading", { name: WELCOME });
    noKey();
    await press("Get started", SETUP);
    await screen.findByRole("heading", { name: "Your setup is ready" });
    noKey();
    await press("Continue", /^Harbor read/);
    noKey();
    await press("Continue", PROJECTS);
    noKey();
    await press("Continue", REPORT);
    noKey();
    expect(app.doctor).toHaveBeenCalledOnce();
    expect(seen()).toBe(true);
  });
});

describe("which First look screen", () => {
  const summary = fixtures.summary("multi");
  const base = {
    scan: null,
    summary,
    summaryPending: false,
    refetching: false,
  };

  it("in the app, reports only once the scan is done and fetched again", () => {
    const app = { ...base, listening: true };
    expect(firstOpenPhase(app)).toBe("reading");
    expect(firstOpenPhase({ ...app, scan: { seq: 1, state: "idle" } })).toBe(
      "reading",
    );
    const done: ScanState = { seq: 2, state: "done", agents: {} };
    expect(firstOpenPhase({ ...app, scan: done, refetching: true })).toBe(
      "reading",
    );
    expect(firstOpenPhase({ ...app, scan: done })).toBe("report");
    const failed: ScanState = { seq: 2, state: "failed", error: "x" };
    expect(firstOpenPhase({ ...app, scan: failed })).toBe("report");
    expect(
      firstOpenPhase({
        ...app,
        scan: failed,
        summary: { ...summary, takenAt: null },
      }),
    ).toBe("failed");
  });

  it("in a browser, reports once the server holds a scan", () => {
    const browser = { ...base, listening: false };
    expect(firstOpenPhase({ ...browser, summaryPending: true })).toBe(
      "loading",
    );
    expect(
      firstOpenPhase({ ...browser, summary: { ...summary, takenAt: null } }),
    ).toBe("reading");
    expect(firstOpenPhase(browser)).toBe("report");
    // An older server with no summary route has nothing to wait on.
    expect(firstOpenPhase({ ...browser, summary: null })).toBe("report");
  });

  it("says what it read in plain words", () => {
    expect(readLine(1, ["claude"], null)).toBe(
      "Harbor read 1 rule, memory or skill from Claude Code. Nothing left this computer.",
    );
  });

  it("counts each skill the person installed once, and no plugin or built-in skill", () => {
    const shared = "/u/.agents/skills/cook/SKILL.md";
    const skill = (over: Partial<SkillView>): SkillView => ({
      agent: "claude",
      name: "x",
      source: "user",
      path: shared,
      plugin: null,
      repoId: null,
      tokens: 10,
      uses30: 0,
      description: null,
      readOnly: null,
      folderLocked: null,
      ...over,
    });
    const items = [
      { source: { kind: "claude-md" as const, path: "/r/CLAUDE.md", line: 1 } },
      { source: { kind: "skill" as const, path: shared, line: 1 } },
      {
        source: {
          kind: "skill" as const,
          path: "/u/.claude/skills/cook/SKILL.md",
          line: 1,
        },
      },
    ];
    const skills = [
      skill({ agent: "codex" }),
      skill({ path: "/u/.claude/skills/cook/SKILL.md", realPath: shared }),
      skill({ source: "plugin", plugin: "p@m", path: "/p/SKILL.md" }),
      skill({ source: "built-in", path: "built-in:pdf" }),
    ];
    // 1 rule, and cook once, though two agents list it.
    expect(readCount(3, items, skills)).toBe(2);
    expect(readCount(3, items, null)).toBe(3);
  });
});
