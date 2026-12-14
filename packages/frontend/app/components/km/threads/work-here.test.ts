import { describe, expect, it } from "vitest";

import type { HowToSummary } from "@/lib/api/how-tos";
import type { SkillView } from "@/lib/api/knowledge-contract";
import type { RepoBindingRow } from "@/lib/api/repo-bindings";

import { chatLines, type ThreadHowTo, type ThreadMessage } from "./model";
import {
  bindingFor,
  folderName,
  howToInstruction,
  howTosHere,
  savedHowToId,
  skillsHere,
} from "./work-here";

const howTo = (
  id: string,
  spaceId: string | null,
  extra: Partial<HowToSummary> = {},
): HowToSummary => ({
  id,
  title: `Title ${id}`,
  whenToUse: `When ${id}`,
  spaceId,
  spaceName: null,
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

const binding = (
  originUrl: string,
  spaceId: string | null,
  displayName: string | null = null,
): RepoBindingRow => ({
  id: originUrl,
  originUrl,
  displayName,
  spaceId,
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
  description: `What ${name} does`,
  ...extra,
});

describe("the chat's repo and its Space", () => {
  const rows = [
    binding("github.com/acme/harbor-cloud", "s-cloud"),
    binding("github.com/acme/shop.git", "s-shop"),
    binding("local:notes", null, "notes"),
  ];

  it("finds the binding by the folder's name first, then by the repo's name", () => {
    expect(folderName("/Users/dev/shop/")).toBe("shop");
    expect(bindingFor(rows, "/Users/dev/shop", null)?.spaceId).toBe("s-shop");
    // The folder `~/harbor` is the remote `harbor-cloud`.
    expect(bindingFor(rows, "/Users/dev/harbor", "harbor-cloud")?.spaceId).toBe(
      "s-cloud",
    );
    expect(bindingFor(rows, "/Users/dev/notes", null)?.originUrl).toBe(
      "local:notes",
    );
    expect(bindingFor(rows, "/Users/dev/other", "other")).toBeNull();
    expect(bindingFor(rows, null, null)).toBeNull();
  });
});

describe("howTosHere", () => {
  const list = [
    howTo("a", "s1", { citedCount: 1 }),
    howTo("b", "s2", { citedCount: 9 }),
    howTo("c", "s1", { citedCount: 5 }),
    howTo("d", "s1", { status: "PENDING", citedCount: 99 }),
    howTo("e", "s1", { status: "ARCHIVED" }),
  ];

  it("lists the live how-tos of the repo's Space, most used first", () => {
    expect(howTosHere(list, "s1").map((h) => h.id)).toEqual(["c", "a"]);
    expect(howTosHere(list, "s2")).toEqual([
      { id: "b", title: "Title b", whenToUse: "When b" },
    ]);
  });

  it("with no Space known, lists them only when they all sit in one", () => {
    expect(howTosHere(list, null)).toEqual([]);
    expect(
      howTosHere([howTo("a", "s1"), howTo("c", "s1")], null).map((h) => h.id),
    ).toEqual(["a", "c"]);
  });
});

describe("savedHowToId", () => {
  it("finds the saved page by its title, a live one first", () => {
    const list = [
      howTo("old", "s1", { title: "Release the CLI", status: "PENDING" }),
      howTo("live", "s2", { title: "Release the CLI" }),
    ];
    expect(savedHowToId(list, " release the cli ")).toBe("live");
    expect(savedHowToId([list[0] as HowToSummary], "Release the CLI")).toBe(
      "old",
    );
    expect(savedHowToId(list, "Something else")).toBeNull();
  });
});

describe("howToInstruction", () => {
  it("asks the agent to open the how-to by its name and follow it", () => {
    expect(howToInstruction("Release the CLI")).toBe(
      `Follow Harbor's how-to "Release the CLI": open it first, then do its steps.`,
    );
  });
});

describe("skillsHere", () => {
  it("keeps the agent's skills here and everywhere, on, not built in, one per name, most used first", () => {
    const skills = [
      skill("deploy", { repoId: "shop", source: "project", uses30: 3 }),
      skill("deploy", { uses30: 3 }),
      skill("notes", { uses30: 8 }),
      skill("other-project", { repoId: "blog", source: "project" }),
      skill("codex-only", { agent: "codex" }),
      skill("init", { source: "built-in", path: "built-in:init" }),
      skill("off", { override: "off" }),
      skill("harbor-review", { source: "plugin", plugin: "harbor@market" }),
    ];
    const here = skillsHere(skills, "claude", "shop");
    expect(here.map((s) => `${s.name}:${s.repoId ?? "all"}`)).toEqual([
      "notes:all",
      "deploy:shop",
      "harbor-review:all",
    ]);
    expect(skillsHere(skills, "codex", null).map((s) => s.name)).toEqual([
      "codex-only",
    ]);
  });
});

describe("a saved how-to in the chat", () => {
  const messages: ThreadMessage[] = [
    { role: "user", text: "fix the cart", at: "2026-12-10T09:00:00.000Z" },
    { role: "agent", text: "Fixed.", at: "2026-12-10T09:01:00.000Z" },
    { role: "user", text: "write it down", at: "2026-12-10T09:02:00.000Z" },
    { role: "agent", text: "Saved.", at: "2026-12-10T09:04:00.000Z" },
  ];
  const saved: ThreadHowTo = {
    at: "2026-12-10T09:03:00.000Z",
    title: "Release the CLI",
    state: "live",
    messageIndex: 2,
  };

  it("sits right under the person's message of its turn", () => {
    const lines = chatLines(messages, [], { howTos: [saved] });
    expect(lines.map((line) => line.kind)).toEqual([
      "message",
      "message",
      "message",
      "howto",
      "message",
    ]);
  });

  it("goes where its time falls when no message fits, and is absent with none", () => {
    const placed = chatLines(messages, [], {
      howTos: [{ ...saved, messageIndex: null }],
    });
    expect(placed.map((line) => line.kind)).toEqual([
      "message",
      "message",
      "message",
      "howto",
      "message",
    ]);
    expect(chatLines(messages, [], { howTos: null })).toHaveLength(4);
  });
});
