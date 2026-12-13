import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HowToSummary } from "@/lib/api/how-tos";
import type { SkillView } from "@/lib/api/knowledge-contract";
import type { RepoBindingRow } from "@/lib/api/repo-bindings";

import { ChatHowToSaved } from "./howto-line";
import type { AgentThread } from "./model";
import { skillPath, WorkHere } from "./work-here-panel";

const data = vi.hoisted(() => ({
  howTos: [] as HowToSummary[],
  bindings: [] as RepoBindingRow[],
  skills: [] as SkillView[],
  repos: [] as { id: string; name: string }[],
}));

vi.mock("@/lib/api/how-tos", () => ({
  useHowTos: () => ({ data: data.howTos }),
}));
vi.mock("@/lib/api/repo-bindings", () => ({
  useRepoBindings: () => ({ data: data.bindings }),
}));
vi.mock("@/components/km/api", () => ({
  useSkills: () => ({ data: data.skills }),
  useSummary: () => ({ data: { repos: data.repos } }),
}));

const howTo = (
  id: string,
  title: string,
  extra: Partial<HowToSummary> = {},
): HowToSummary => ({
  id,
  title,
  whenToUse: `When you ${title.toLowerCase()}`,
  spaceId: "s-shop",
  spaceName: "Shop",
  status: "ACTIVE",
  version: 1,
  openCount: 0,
  citedCount: 0,
  lastOpenedAt: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  heldCount: 0,
  lastEditor: null,
  ...extra,
});

const skill = (name: string, extra: Partial<SkillView> = {}): SkillView => ({
  agent: "claude",
  name,
  source: "user",
  path: `/home/.claude/skills/${name}/SKILL.md`,
  plugin: null,
  repoId: null,
  tokens: 40,
  uses30: 0,
  description: `What ${name} does\nMore lines.`,
  ...extra,
});

const THREAD = {
  id: "t1",
  vendor: "claude",
  cwd: "/Users/dev/shop",
  repo: "shop",
} as unknown as AgentThread;

function renderHere(thread: AgentThread = THREAD): void {
  render(
    <MemoryRouter>
      <WorkHere thread={thread} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  data.howTos = [
    howTo("h1", "Release the CLI", { citedCount: 4 }),
    howTo("h2", "Rotate the keys", { citedCount: 2 }),
    howTo("h3", "Deploy the site", { citedCount: 1 }),
    howTo("h4", "Cut a branch"),
    howTo("h5", "Elsewhere", { spaceId: "s-blog" }),
  ];
  data.bindings = [
    {
      id: "b1",
      originUrl: "github.com/acme/shop",
      displayName: null,
      spaceId: "s-shop",
    },
  ];
  data.repos = [{ id: "r-shop", name: "shop" }];
  data.skills = [
    skill("deploy", { repoId: "r-shop", source: "project", uses30: 5 }),
    skill("notes"),
    skill("codex-thing", { agent: "codex" }),
  ];
});

describe("How-tos here", () => {
  it("lists the how-tos of this project's Space, three first, each opening its page", () => {
    renderHere();
    const section = screen.getByRole("region", { name: "How-tos here" });
    expect(within(section).getByText("4")).toBeInTheDocument();
    const links = within(section).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/knowledge/how-tos/h1",
      "/knowledge/how-tos/h2",
      "/knowledge/how-tos/h3",
    ]);
    expect(
      within(section).getByText("When you release the cli"),
    ).toBeInTheDocument();
    expect(within(section).queryByText("Elsewhere")).toBeNull();
    fireEvent.click(
      within(section).getByRole("button", { name: "Show all 4" }),
    );
    expect(within(section).getByText("Cut a branch")).toBeInTheDocument();
    expect(
      within(section).getByRole("button", { name: "Show fewer" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("is not there when no how-to reaches the project", () => {
    data.howTos = [howTo("h5", "Elsewhere", { spaceId: "s-blog" })];
    renderHere();
    expect(screen.queryByRole("region", { name: "How-tos here" })).toBeNull();
  });
});

describe("the agent's skills here", () => {
  it("lists this agent's skills in the project and everywhere, each opening its Skills entry", () => {
    renderHere();
    const section = screen.getByRole("region", {
      name: "Claude Code's skills here",
    });
    const links = within(section).getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveTextContent("Deploy");
    expect(links[0]).toHaveTextContent("What deploy does");
    expect(links[0]).not.toHaveTextContent("More lines.");
    const deploy = skill("deploy", { repoId: "r-shop", source: "project" });
    expect(links[0]).toHaveAttribute("href", skillPath(deploy, "r-shop"));
    expect(skillPath(deploy, "r-shop")).toBe(
      `/knowledge?type=skills&agent=claude&repo=r-shop&skill=${encodeURIComponent(deploy.path)}`,
    );
    expect(within(section).queryByText("Codex thing")).toBeNull();
  });

  it("follows the chat's agent", () => {
    renderHere({ ...THREAD, vendor: "codex" } as AgentThread);
    const section = screen.getByRole("region", {
      name: "Codex's skills here",
    });
    expect(within(section).getAllByRole("link")).toHaveLength(1);
  });
});

describe("Harbor saved how-to, in the chat", () => {
  it("names the how-to and opens its page, found by its title", () => {
    render(
      <MemoryRouter>
        <ChatHowToSaved
          howTo={{
            at: "2026-12-10T09:03:00.000Z",
            title: "Release the CLI",
            state: "live",
            messageIndex: 2,
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("Harbor saved how-to")).toBeInTheDocument();
    expect(screen.getByText(/Every agent can open it now/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Release the CLI" }),
    ).toHaveAttribute("href", "/knowledge/how-tos/h1");
  });

  it("says when it waits for review, and opens the list while Harbor's list does not have it", () => {
    render(
      <MemoryRouter>
        <ChatHowToSaved
          howTo={{
            at: "2026-12-10T09:03:00.000Z",
            title: "Brand new",
            state: "waiting",
            messageIndex: null,
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/Waiting for your review/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Brand new" })).toHaveAttribute(
      "href",
      "/library?kind=HOW_TO",
    );
  });
});
