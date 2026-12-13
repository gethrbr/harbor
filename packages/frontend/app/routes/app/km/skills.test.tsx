// Knowledge's Skills tab, the one place for skills (`/knowledge?type=skills`):
// every skill grouped by where it applies, its use in 30
// days (Unused in amber), what it costs, a switch (none for a built-in), and
// "Turn off N unused" as the skills card's own decision.
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePickedProject } from "@/components/km/picked-project";
import { useDecisions } from "@/components/km/session-store";
import { fakeApi, renderAt } from "@/components/km/test-kit";
import type {
  Finding,
  HarborBridge,
  SkillView,
} from "@/lib/api/knowledge-contract";

import KnowledgeRoute from "./knowledge";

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
  },
}));
vi.mock("sonner", () => ({ toast: hoisted.toast }));

const HOME = "/Users/dev/.claude";
const WEB = "/Users/dev/code/shop-web";

const skill = (
  name: string,
  uses30: number | null,
  extra: Partial<SkillView> = {},
): SkillView => ({
  agent: "claude",
  name,
  source: "user",
  path: `${HOME}/skills/${name}/SKILL.md`,
  plugin: null,
  repoId: null,
  tokens: 60,
  uses30,
  description: `What ${name} does`,
  ...extra,
});

const SKILLS: SkillView[] = [
  skill("init", null, {
    source: "built-in",
    path: "built-in:init",
    description: null,
    tokens: 40,
  }),
  skill("suite-review", 2, {
    source: "plugin",
    plugin: "suite@market",
    path: `${HOME}/plugins/cache/market/suite/skills/suite-review/SKILL.md`,
  }),
  skill("web-deploy", 0, {
    source: "project",
    repoId: "shop-web",
    path: `${WEB}/.claude/skills/web-deploy/SKILL.md`,
  }),
  skill("release-notes", 12),
  skill("old-thing", 0),
];

/** The skills card the server builds for the two unused ones. */
const CARD: Finding = {
  id: "cost-skills",
  kind: "cost",
  repoId: null,
  short: "2 skills not used in 30 days",
  question:
    "You used 1 of your 3 skills in the last 30 days. Turn off the other 2?",
  why: "Claude Code has room to describe only some of your skills.",
  evidence: [],
  proof: "Used 0 times in the last 30 days.",
  thinker: null,
  status: "open",
  options: [
    {
      id: "off",
      label: "Turn them off",
      detail: "Claude Code stops listing them.",
      suggested: true,
      changes: [
        {
          type: "skill-setting",
          path: `${HOME}/settings.json`,
          skill: "old-thing",
          value: "off",
          before: null,
        },
        {
          type: "skill-setting",
          path: `${WEB}/.claude/settings.local.json`,
          skill: "web-deploy",
          value: "off",
          before: null,
        },
      ],
    },
    {
      id: "keep",
      label: "Leave them on",
      detail: "Change nothing.",
      suggested: false,
      changes: [{ type: "none" }],
    },
  ],
};

let bridge: HarborBridge & {
  applyChanges: ReturnType<typeof vi.fn>;
};

async function openSkills(query = ""): Promise<void> {
  // Through Knowledge, as the sidebar opens it: the tab is this list.
  renderAt(
    `/knowledge?type=skills${query}`,
    [{ path: "/knowledge", element: <KnowledgeRoute /> }],
    <Address />,
  );
  await screen.findByTestId("skills-summary");
}

/** The address the page is at, to check what a menu wrote into it. */
function Address(): React.ReactElement {
  const { search } = useLocation();
  return <output data-testid="address">{search}</output>;
}

const shownSkills = (): (string | undefined)[] =>
  screen.getAllByTestId("skill-row").map((r) => r.dataset.skill);

function row(name: string): HTMLElement {
  // A plugin's skills sit inside its row: open every plugin first.
  for (const plugin of screen.queryAllByTestId("plugin-row")) {
    const button = within(plugin).getAllByRole("button")[0];
    if (button?.getAttribute("aria-expanded") === "false")
      fireEvent.click(button);
  }
  const found = screen
    .getAllByTestId("skill-row")
    .find((r) => r.dataset.skill === name);
  if (!found) throw new Error(`no row for ${name}`);
  return found;
}

beforeEach(() => {
  hoisted.api = fakeApi({
    skills: SKILLS,
    findings: (list) => [...list, CARD],
  });
  bridge = {
    scanNow: vi.fn(async () => undefined),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
  };
  window.harbor = bridge;
  useDecisions.setState({ done: new Set(), last: null });
  vi.clearAllMocks();
});

afterEach(() => {
  delete window.harbor;
  usePickedProject.setState({ project: null });
});

describe("Skills", () => {
  // Fresh-eyes F9: Review took a first-time user off Skills to Overview.
  it("lists the plugins worth cleaning up, and Review opens the choices right here", async () => {
    const plugin: Finding = {
      ...CARD,
      id: "plugin-posthog",
      kind: "plugin-unused",
      short: "The posthog plugin's 161 skills were used once in 30 days",
      question:
        "The posthog plugin adds 161 skills to every message. You used one of them once in 30 days.",
    };
    hoisted.api = fakeApi({
      skills: SKILLS,
      findings: (list) => [...list, CARD, plugin],
    });
    await openSkills();
    const list = screen.getByRole("region", { name: "Worth cleaning up" });
    // The first group of the list, with its count, as every group is drawn.
    expect(screen.getAllByRole("region")[0]).toBe(list);
    expect(within(list).getByRole("heading")).toHaveTextContent(
      "Worth cleaning up",
    );
    expect(list).toHaveTextContent(/^Worth cleaning up1/);
    // One line, not the card's paragraph, and no link off the page.
    expect(within(list).queryByRole("link")).toBeNull();
    const review = within(list).getByRole("button", { name: /posthog plugin/ });
    expect(review).toHaveTextContent("161 skills were used once in 30 days");
    expect(review).not.toHaveTextContent("to every message");
    expect(review).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(review);
    expect(review).toHaveAttribute("aria-expanded", "true");
    const choices = within(list).getByRole("group", { name: "Choices" });
    expect(choices).toHaveTextContent("to every message");
    // The suggested choice is the primary button; never red.
    fireEvent.click(
      within(choices).getByRole("button", { name: "Leave them on" }),
    );
    await waitFor(() =>
      expect(
        api().calls.filter(
          (c) =>
            c.method === "post" &&
            c.url === "/knowledge/findings/plugin-posthog/decision",
        ),
      ).toHaveLength(1),
    );
    // Decided, the line leaves the list; Skills stays open.
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /posthog plugin/ }),
      ).toBeNull(),
    );
    expect(screen.getByTestId("skills-summary")).toBeInTheDocument();
  });

  it("groups everywhere first, then each project, plugins, and built-in last", async () => {
    await openSkills();
    const sections = screen
      .getAllByRole("region")
      .map((s) => s.getAttribute("aria-label"));
    expect(sections).toEqual([
      "All projects",
      "shop-web",
      "Plugins",
      "Built into the agent",
    ]);
    const everywhere = within(
      screen.getByRole("region", { name: "All projects" }),
    );
    // Readable names, by name, with the group's count.
    expect(
      everywhere.getAllByTestId("skill-row").map((r) => r.dataset.skill),
    ).toEqual(["old-thing", "release-notes"]);
    expect(everywhere.getByText("Release notes")).toBeInTheDocument();
    expect(everywhere.getByRole("heading")).toHaveTextContent("All projects");
    expect(
      screen.getByRole("region", { name: "All projects" }),
    ).toHaveTextContent(/^All projects2/);
    // A plugin is one row: its name, where it came from, what it brings; it opens to its skills.
    const plugin = screen.getByTestId("plugin-row");
    expect(plugin).toHaveTextContent("suite");
    expect(plugin).toHaveTextContent("from market");
    expect(plugin).toHaveTextContent("1 skill");
    expect(within(row("suite-review")).getByText("suite")).toBeInTheDocument();
  });

  it("sums up the count, the unused and the words before every message", async () => {
    await openSkills();
    // On and applying everywhere: init 40, suite-review 60, release-notes 60,
    // old-thing 60 = 220 pieces, about 170 words. web-deploy is one project's.
    // One count; plugins and built-in skills sit in their own groups.
    expect(screen.getByTestId("skills-summary").textContent).toBe("3 skills.");
    expect(screen.getByTestId("skills-detail")).toHaveTextContent(
      "2 not used in 30 days. Together they add about 170 words to every message.",
    );
    expect(screen.queryByText(/tokens/i)).not.toBeInTheDocument();
  });

  it("says Unused a step quieter than the uses, with no amber, and Not measured when unknown", async () => {
    await openSkills();
    const unused = within(row("old-thing")).getByText("Unused");
    expect(unused).toHaveClass("text-text-tertiary");
    expect(unused).not.toHaveClass("text-status-warning");
    const used = within(row("release-notes")).getByText("12 uses");
    expect(used).toHaveClass("text-text-secondary");
    expect(used).not.toHaveClass("text-status-warning");
    expect(within(row("init")).getByText("Not measured")).toBeInTheDocument();
  });

  it("never lets a built-in skill be switched off", async () => {
    await openSkills();
    const builtIn = within(row("init")).getByRole("switch");
    expect(builtIn).toBeDisabled();
    expect(builtIn).toBeChecked();
    expect(within(row("suite-review")).getByRole("switch")).toBeDisabled();
    expect(within(row("old-thing")).getByRole("switch")).toBeEnabled();
  });

  it("Turn off the unused ones makes the skills card's decision, one apply with its overrides", async () => {
    await openSkills();
    fireEvent.click(
      screen.getByRole("button", { name: "Turn off the unused ones" }),
    );
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    expect(bridge.applyChanges).toHaveBeenCalledWith(CARD.options[0].changes);
    const posts = api()
      .calls.filter((c) => c.method === "post")
      .map((c) => [c.url, c.body]);
    expect(posts).toEqual([
      ["/knowledge/findings/cost-skills/decision", { optionId: "off" }],
      ["/knowledge/findings/cost-skills/applied", { ok: true }],
    ]);
    // Nothing built in or from a plugin is touched.
    const touched = CARD.options[0].changes.map((c) =>
      c.type === "skill-setting" ? c.skill : null,
    );
    expect(touched).not.toContain("init");
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Turned off 2 skills",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        }),
      ),
    );
  });

  it("one switch turns one skill off through the Harbor app, with Undo", async () => {
    await openSkills();
    fireEvent.click(within(row("release-notes")).getByRole("switch"));
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      {
        type: "skill-setting",
        path: `${HOME}/settings.json`,
        skill: "release-notes",
        value: "off",
        before: null,
      },
    ]);
    const posts = api()
      .calls.filter((c) => c.method === "post")
      .map((c) => c.url);
    expect(posts).toEqual([
      "/knowledge/skills/setting",
      "/knowledge/items/edits/e-skill/applied",
    ]);
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Release notes is off",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        }),
      ),
    );
  });

  it("Unused only and the project filter narrow the list", async () => {
    await openSkills();
    fireEvent.click(screen.getByRole("button", { name: "Unused only" }));
    expect(
      screen.getAllByTestId("skill-row").map((r) => r.dataset.skill),
    ).toEqual(["old-thing", "web-deploy"]);
    expect(screen.getByTestId("skills-summary")).toHaveTextContent("2 skills");
    expect(screen.getByTestId("skills-detail")).toHaveTextContent(
      "2 not used in 30 days",
    );
  });

  it("follows the sidebar's project picker, and an old ?repo= link", async () => {
    await openSkills("&project=other-app");
    expect(shownSkills()).not.toContain("web-deploy");
    cleanup();
    await openSkills("&project=shop-web");
    expect(shownSkills()).toContain("web-deploy");
    cleanup();
    await openSkills("&repo=other-app");
    expect(shownSkills()).not.toContain("web-deploy");
  });

  it("its own Project menu moves the sidebar's picker, so there is one scope", async () => {
    await openSkills("&repo=other-app");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Project" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "Any project" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("address").textContent).toBe("?type=skills"),
    );
    expect(usePickedProject.getState().project).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Project" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /shop-web/ }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("address").textContent).toBe(
        "?type=skills&project=shop-web",
      ),
    );
    expect(usePickedProject.getState().project).toBe("shop-web");
    expect(shownSkills()).toContain("web-deploy");
  });

  it("opens a panel with the whole description, the path and Open the file", async () => {
    await openSkills();
    fireEvent.click(within(row("old-thing")).getByText("Old thing"));
    // Beside the list, never over it: the rows stay where they are.
    const panel = await screen.findByRole("complementary", {
      name: "Old thing",
    });
    expect(row("web-deploy")).toBeInTheDocument();
    expect(within(panel).getByText("What old-thing does")).toBeInTheDocument();
    expect(
      within(panel).getByText(`${HOME}/skills/old-thing/SKILL.md`),
    ).toBeInTheDocument();
    fireEvent.click(
      within(panel).getByRole("button", { name: /Open the file/ }),
    );
    expect(bridge.openPath).toHaveBeenCalledWith(
      `${HOME}/skills/old-thing/SKILL.md`,
    );
  });

  it("opens the skill a link names (?skill=), as the Threads panel links it", async () => {
    await openSkills(
      `&agent=claude&skill=${encodeURIComponent(`${HOME}/skills/old-thing/SKILL.md`)}`,
    );
    const panel = await screen.findByRole("complementary", {
      name: "Old thing",
    });
    expect(within(panel).getByText("What old-thing does")).toBeInTheDocument();
  });
});

const OLD_THING = `${HOME}/skills/old-thing/SKILL.md`;
const OLD_TEXT =
  "---\nname: old-thing\ndescription: What old-thing does\n---\n\nDo the old thing.\n";
const PLUGIN_PATH = `${HOME}/plugins/cache/market/suite/skills/suite-review/SKILL.md`;

/** The server's answer for each skill, with the plugin one read-only. */
const MANAGED: SkillView[] = SKILLS.map((s) => ({
  ...s,
  readOnly:
    s.source === "built-in"
      ? "This skill is built into the agent and has no file to change."
      : s.source === "plugin"
        ? "This skill comes with a plugin, which puts it back on every update. Change it in the plugin instead."
        : null,
}));

async function openSkill(name: string, title: string): Promise<HTMLElement> {
  fireEvent.click(within(row(name)).getByText(title));
  return screen.findByRole("complementary", { name: title });
}

/** Every write call, as "METHOD url". */
function writes(): string[] {
  return api()
    .calls.filter((c) => c.method === "post" || c.method === "patch")
    .map((c) => `${c.method.toUpperCase()} ${c.url}`);
}

describe("Managing a skill", () => {
  beforeEach(() => {
    hoisted.api = fakeApi({
      skills: MANAGED,
      skillFiles: {
        [OLD_THING]: OLD_TEXT,
        [PLUGIN_PATH]: "---\nname: suite-review\n---\n\nReview.\n",
      },
    });
  });

  it("opens a skill with its whole SKILL.md and what it can do", async () => {
    await openSkills();
    const panel = await openSkill("old-thing", "Old thing");
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
    const text = await within(panel).findByRole("textbox", {
      name: "Old thing: SKILL.md",
    });
    expect(text).toHaveValue(OLD_TEXT);
    expect(text).not.toHaveAttribute("readonly");
    expect(within(panel).getByText("All projects")).toBeInTheDocument();
    expect(
      within(panel).getByRole("button", { name: "Move" }),
    ).toBeInTheDocument();
    const remove = within(panel).getByRole("button", { name: /Remove/ });
    expect(remove).toHaveClass("bg-secondary");
    expect(remove).not.toHaveClass("text-destructive");
    // Nothing to save until the text changes.
    expect(within(panel).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("asks before an unsaved edit is lost: on close, on Esc and on another skill", async () => {
    await openSkills();
    const panel = await openSkill("old-thing", "Old thing");
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
    fireEvent.change(
      await within(panel).findByRole("textbox", {
        name: "Old thing: SKILL.md",
      }),
      { target: { value: "Do the new thing." } },
    );
    // The close button asks, and Keep editing keeps the draft.
    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Keep editing/ }),
    );
    expect(
      within(panel).getByRole("textbox", { name: "Old thing: SKILL.md" }),
    ).toHaveValue("Do the new thing.");
    // Another skill asks too, and nothing else opens until it is answered.
    fireEvent.click(within(row("web-deploy")).getByText("Web deploy"));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(
      screen.getByRole("complementary", { name: "Old thing", hidden: true }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Discard/ }));
    expect(
      await screen.findByRole("complementary", { name: "Web deploy" }),
    ).toBeInTheDocument();
    // A clean pane closes on Esc without asking.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
    expect(writes()).toEqual([]);
  });

  it("shows a plugin's skill read-only, with why and no write controls", async () => {
    await openSkills();
    const panel = await openSkill("suite-review", "Suite review");
    // Read only: the instructions show as text, with no Edit.
    expect(await within(panel).findByTestId("skill-body")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(panel).getByTestId("skill-read-only")).toHaveTextContent(
      "comes with a plugin",
    );
    expect(within(panel).queryByRole("button", { name: "Save" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: /Move to/ })).toBeNull();
    expect(
      within(panel).getByRole("button", { name: /Open the file/ }),
    ).toBeInTheDocument();
  });

  it("saves an edited SKILL.md through the Harbor app, with Undo", async () => {
    await openSkills();
    const panel = await openSkill("old-thing", "Old thing");
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
    const text = await within(panel).findByRole("textbox", {
      name: "Old thing: SKILL.md",
    });
    const after = OLD_TEXT.replace("Do the old thing.", "Do the new thing.");
    fireEvent.change(text, { target: { value: after } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      { type: "file-edit", path: OLD_THING, before: OLD_TEXT, after },
    ]);
    await waitFor(() =>
      expect(writes()).toEqual([
        "PATCH /knowledge/skills/file",
        "POST /knowledge/items/edits/e-skill-edit/applied",
      ]),
    );
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Saved Old thing",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        }),
      ),
    );
    // The app reads the skills again, so the list shows what is on disk.
    expect(bridge.scanNow).toHaveBeenCalled();
  });

  it("removes a skill only after a confirm that names the action", async () => {
    await openSkills();
    const panel = await openSkill("old-thing", "Old thing");
    fireEvent.click(within(panel).getByRole("button", { name: /Remove/ }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("Remove Old thing?");
    expect(confirm).toHaveTextContent("Undo in Changes puts every file back");
    expect(bridge.applyChanges).not.toHaveBeenCalled();
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Remove skill" }),
    );
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      { type: "skill-remove", path: OLD_THING },
    ]);
    await waitFor(() =>
      expect(writes()).toEqual([
        "POST /knowledge/skills/remove",
        "POST /knowledge/items/edits/e-skill-remove/applied",
      ]),
    );
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Removed Old thing",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        }),
      ),
    );
  });

  it("Cancel in the app's diff dialog changes nothing and shows no error", async () => {
    bridge.applyChanges.mockResolvedValueOnce({ ok: false, cancelled: true });
    await openSkills();
    const panel = await openSkill("old-thing", "Old thing");
    fireEvent.click(within(panel).getByRole("button", { name: /Remove/ }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Remove skill" }),
    );
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(writes()).toContain(
        "POST /knowledge/items/edits/e-skill-remove/applied",
      ),
    );
    expect(hoisted.toast.error).not.toHaveBeenCalled();
    expect(hoisted.toast.success).not.toHaveBeenCalled();
  });

  it("moves a skill from Everywhere into one project", async () => {
    await openSkills();
    const panel = await openSkill("old-thing", "Old thing");
    fireEvent.pointerDown(within(panel).getByRole("button", { name: "Move" }), {
      button: 0,
      ctrlKey: false,
    });
    // Where it is now can't be picked.
    expect(
      await screen.findByRole("menuitem", { name: "All projects" }),
    ).toHaveAttribute("data-disabled");
    fireEvent.click(screen.getByRole("menuitem", { name: "shop-web" }));
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      {
        type: "skill-move",
        path: OLD_THING,
        to: "/Users/dev/code/shop-web/.claude/skills/old-thing/SKILL.md",
      },
    ]);
    const move = api().calls.find((c) => c.url === "/knowledge/skills/move");
    expect(move?.body).toEqual({ path: OLD_THING, repoId: "shop-web" });
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Moved Old thing to shop-web",
        expect.anything(),
      ),
    );
  });

  it("New skill writes <place>/.claude/skills/<name>/SKILL.md, with Undo", async () => {
    await openSkills();
    fireEvent.click(screen.getByRole("button", { name: /New skill/ }));
    const sheet = await screen.findByRole("complementary", {
      name: "New skill",
    });
    fireEvent.change(within(sheet).getByLabelText("Name"), {
      target: { value: "Ship Notes" },
    });
    // Typed words become a folder name.
    expect(within(sheet).getByLabelText("Name")).toHaveValue("ship-notes");
    fireEvent.change(within(sheet).getByLabelText("When to use it"), {
      target: { value: "Write the ship notes" },
    });
    fireEvent.change(within(sheet).getByLabelText("Steps"), {
      target: { value: "List what shipped." },
    });
    fireEvent.click(within(sheet).getByRole("button", { name: "Add skill" }));
    await waitFor(() => expect(bridge.applyChanges).toHaveBeenCalledTimes(1));
    const create = api().calls.find(
      (c) => c.method === "post" && c.url === "/knowledge/skills",
    );
    expect(create?.body).toEqual({
      name: "ship-notes",
      description: "Write the ship notes",
      body: "List what shipped.",
      repoId: null,
    });
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      expect.objectContaining({
        type: "skill-create",
        path: `${HOME}/skills/ship-notes/SKILL.md`,
      }),
    ]);
    await waitFor(() =>
      expect(hoisted.toast.success).toHaveBeenCalledWith(
        "Added ship-notes",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Undo" }),
        }),
      ),
    );
  });

  it("New skill says what is missing or taken before asking the server", async () => {
    await openSkills();
    fireEvent.click(screen.getByRole("button", { name: /New skill/ }));
    const sheet = await screen.findByRole("complementary", {
      name: "New skill",
    });
    fireEvent.change(within(sheet).getByLabelText("Name"), {
      target: { value: "old-thing" },
    });
    fireEvent.click(within(sheet).getByRole("button", { name: "Add skill" }));
    expect(
      within(sheet).getByText("There is already a skill with this name here."),
    ).toBeInTheDocument();
    expect(
      within(sheet).getByText(
        "Say what it does and when an agent should use it.",
      ),
    ).toBeInTheDocument();
    expect(writes()).toEqual([]);
    expect(bridge.applyChanges).not.toHaveBeenCalled();
  });
});

// `npx skills` links `.claude/skills/<name>` to `.agents/skills/<name>`.
describe("A skill reached through a link", () => {
  const COOK = `${HOME}/skills/cook/SKILL.md`;
  const COOK_REAL = "/Users/dev/.agents/skills/cook/SKILL.md";
  const COOK_TEXT = "---\nname: cook\ndescription: Cook it\n---\n\nBody.\n";
  const BARE = `${HOME}/plugins/cache/market/suite/skills/bare/SKILL.md`;

  beforeEach(() => {
    hoisted.api = fakeApi({
      skills: [
        ...MANAGED,
        {
          ...skill("cook", 1, { realPath: COOK_REAL }),
          readOnly: null,
          folderLocked:
            "This skill is a link to /Users/dev/.agents/skills/cook, which other agents can read too. Harbor saves edits to that file, but will not move or remove the link. Remove it with the tool that added it, such as npx skills.",
        },
        {
          ...skill("bare", 1, {
            source: "plugin",
            plugin: "suite@market",
            path: BARE,
            description: null,
          }),
          readOnly: "This skill comes with a plugin.",
        },
      ],
      skillFiles: { [COOK]: COOK_TEXT, [BARE]: "No frontmatter.\n" },
    });
  });

  it("can be edited at the shared file, but has no Move or Remove, and says why", async () => {
    await openSkills();
    const panel = await openSkill("cook", "Cook");
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
    const text = await within(panel).findByRole("textbox", {
      name: "Cook: SKILL.md",
    });
    expect(text).not.toHaveAttribute("readonly");
    expect(within(panel).getByText(COOK_REAL)).toBeInTheDocument();
    expect(within(panel).getByTestId("skill-read-only")).toHaveTextContent(
      "will not move or remove the link",
    );
    expect(
      within(panel).getByRole("button", { name: "Save" }),
    ).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: /Move to/ })).toBeNull();
    fireEvent.click(
      within(panel).getByRole("button", { name: /Open the file/ }),
    );
    expect(bridge.openPath).toHaveBeenCalledWith(COOK_REAL);
  });

  it("says a file skill with no description has none in its SKILL.md, not that it has no file", async () => {
    await openSkills();
    const panel = await openSkill("bare", "Bare");
    expect(
      within(panel).getByText("No description in its SKILL.md."),
    ).toBeInTheDocument();
    expect(within(panel).queryByText(/no file of its own/)).toBeNull();
  });

  it("still says a built-in skill ships with its agent", async () => {
    await openSkills();
    const panel = await openSkill("init", "Init");
    expect(
      within(panel).getByText(
        "Ships with Claude Code; it has no file of its own.",
      ),
    ).toBeInTheDocument();
  });
});
