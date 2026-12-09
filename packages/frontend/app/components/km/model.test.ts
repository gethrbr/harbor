import { describe, expect, it } from "vitest";

import {
  agentsFound,
  attemptsLine,
  attemptsOf,
  dayLabel,
  describeChanges,
  flagsByItem,
  isSolo,
  missLine,
  nowSays,
  optionWritesFiles,
  partLabel,
  reachOf,
  ruleWords,
  shortPath,
  fileInProject,
  kindTone,
  optionMeaning,
} from "./model";
import { fixtures } from "./test-kit";

const REPOS = ["shop-web", "shop-api", "docs"];

describe("agentsFound", () => {
  it("is every agent some rule reaches, Claude Code first", () => {
    expect(agentsFound(fixtures.views("multi").items)).toEqual([
      "claude",
      "codex",
      "cursor",
      "copilot",
    ]);
  });

  it("is one agent on a Claude-only Mac, which is one-agent mode", () => {
    const agents = agentsFound(fixtures.views("solo").items);
    expect(agents).toEqual(["claude"]);
    expect(isSolo(agents)).toBe(true);
  });
});

describe("reachOf", () => {
  const all = ["claude", "codex", "cursor", "copilot"] as const;
  it("says every agent, one agent, or names the few", () => {
    expect(reachOf([...all], [...all])).toEqual({
      shape: "all",
      label: "All of them",
    });
    expect(reachOf(["codex"], [...all])).toEqual({
      shape: "one",
      label: "Codex only",
    });
    expect(reachOf(["claude", "cursor"], [...all])).toEqual({
      shape: "some",
      label: "Claude Code + Cursor",
    });
  });
});

describe("describeChanges", () => {
  it("names each file it changes, and how", () => {
    const conflict = fixtures
      .findings("multi")
      .find((f) => f.id === "conflict-tests");
    const option = conflict?.options[0];
    expect(option && describeChanges(option.changes, REPOS)).toEqual([
      "shop-web/.github/copilot-instructions.md reworded",
    ]);
    expect(option && optionWritesFiles(option)).toBe(true);
  });

  it("counts learnings and names a guardrail's repo", () => {
    expect(
      describeChanges(
        [
          { type: "harbor-rule", text: "a", repoId: null },
          { type: "harbor-rule", text: "b", repoId: null },
          {
            type: "guardrail",
            pattern: "x",
            message: "y",
            repoId: "shop-web",
            mode: "block",
          },
        ],
        REPOS,
      ),
    ).toEqual(["2 learnings", "A block in shop-web"]);
    expect(describeChanges([{ type: "none" }], REPOS)).toEqual([
      "Nothing changes",
    ]);
  });
});

describe("shortPath", () => {
  it("starts inside the repo, or at ~ under home", () => {
    expect(shortPath("/Users/dev/code/shop-web/AGENTS.md", REPOS)).toBe(
      "shop-web/AGENTS.md",
    );
    expect(shortPath("/Users/dev/.claude/CLAUDE.md", REPOS)).toBe(
      "~/.claude/CLAUDE.md",
    );
  });
});

describe("fileInProject", () => {
  it("names a file inside its project, so the line under it carries the project", () => {
    // "Who gets what" cut "shop-web/.cursor/rules/style.mdc" to "shop-web/.curso..." (walk, 2026-12-09).
    expect(
      fileInProject("/Users/dev/code/shop-web/.cursor/rules/style.mdc", REPOS),
    ).toBe(".cursor/rules/style.mdc");
    expect(fileInProject("/Users/dev/code/shop-web/CLAUDE.md", REPOS)).toBe(
      "CLAUDE.md",
    );
    expect(fileInProject("/Users/dev/.claude/CLAUDE.md", REPOS)).toBe(
      "~/.claude/CLAUDE.md",
    );
  });
});

describe("flagsByItem", () => {
  it("flags both sides of a conflict, naming the other side's agents", () => {
    const views = fixtures.views("multi");
    const flags = flagsByItem(views.items, fixtures.findings("multi"), false);
    const vitest = views.items.find(
      (i) => i.text === "Tests run on vitest: pnpm test",
    );
    const jest = views.items.find((i) =>
      i.text.startsWith("Run the tests with jest"),
    );
    expect(vitest && flags.get(vitest.id)?.label).toBe(
      "disagrees with Copilot",
    );
    expect(jest && flags.get(jest.id)?.label).toBe(
      "disagrees with Claude Code + Cursor",
    );
    const node = views.items.find(
      (i) => i.text === "Node 20 is the supported runtime",
    );
    expect(node && flags.get(node.id)?.kind).toBe("stale");
  });

  it("with one agent, names where the other side is written", () => {
    const views = fixtures.views("solo");
    const flags = flagsByItem(views.items, fixtures.findings("solo"), true);
    const vitest = views.items.find(
      (i) => i.text === "Tests run on vitest: pnpm test",
    );
    expect(vitest && flags.get(vitest.id)?.label).toBe(
      "disagrees with memories Claude saved itself",
    );
  });
});

describe("dayLabel", () => {
  it("says Today and Yesterday, then the date", () => {
    const now = new Date(2026, 11, 6, 12);
    expect(dayLabel(new Date(2026, 11, 6, 9).toISOString(), now)).toBe("Today");
    expect(dayLabel(new Date(2026, 11, 5, 23).toISOString(), now)).toBe(
      "Yesterday",
    );
    expect(dayLabel(new Date(2026, 11, 2, 10).toISOString(), now)).toBe(
      "Dec 2",
    );
  });
});

describe("the plain lines", () => {
  const multi = fixtures.findings("multi");
  const conflict = multi.find((f) => f.id === "conflict-tests");
  const broken = multi.find((f) => f.id === "broken-npm-install");

  it("says who changed once a disagreement is settled", () => {
    if (!conflict) throw new Error("no conflict-tests in the fixture");
    const vitest = conflict.options.find((o) => o.id === "keep-first");
    if (!vitest) throw new Error("no keep-first option");
    expect(nowSays(conflict, 0, vitest)).toBe("Copilot now says vitest too");
    const both = { ...vitest, label: "Keep both" };
    expect(nowSays(conflict, 0, both)).toBe("Copilot now agrees");
  });

  it("counts the runs of an ignored rule, with the latest date and no branch", () => {
    if (!broken) throw new Error("no broken-npm-install in the fixture");
    const attempts = attemptsOf(broken);
    expect(attempts).toHaveLength(4);
    expect(attempts[0]).toMatchObject({
      command: "npm install stripe",
      who: "Claude Code, Dec 4",
    });
    expect(attemptsLine(attempts)).toBe(
      "Tried 4 times this month (latest Dec 4)",
    );
    expect(attemptsLine(attempts.slice(3))).toBe(
      "Tried once this month (latest Nov 14)",
    );
  });

  it("says the real total when the card carries only the latest runs", () => {
    // Real data: 59 runs, 5 shown, and the card said "Tried 5 times".
    if (!broken) throw new Error("no broken-npm-install in the fixture");
    const attempts = attemptsOf(broken);
    expect(attemptsLine(attempts, "59 times in 12 past chats.")).toBe(
      "Ran 59 times in 12 past chats (latest Dec 4)",
    );
    expect(attemptsLine(attempts.slice(3), "Once in 1 past chat.")).toBe(
      "Ran once in 1 past chat (latest Nov 14)",
    );
  });

  it("names who misses a rule", () => {
    expect(missLine(["codex"])).toBe("Codex doesn't know it");
    expect(missLine(["codex", "cursor", "copilot"])).toBe(
      "Codex, Cursor and Copilot don't know it",
    );
  });

  it("writes a skill's folder name as words", () => {
    const skill = {
      text: "release-notes: write release notes from the PRs",
      source: { kind: "skill" as const, path: "/x/SKILL.md", line: null },
    };
    expect(ruleWords(skill)).toBe(
      "Release notes: write release notes from the PRs",
    );
    expect(
      ruleWords({ ...skill, source: { ...skill.source, kind: "claude-md" } }),
    ).toBe(skill.text);
  });

  it("reads a rule's markdown as plain words, the way a person sees it", () => {
    const rule = (text: string) =>
      ruleWords({
        text,
        source: { kind: "agents-md", path: "/x/AGENTS.md", line: 1 },
      });
    expect(
      rule("**Product:** a studio for animated *series* in any style"),
    ).toBe("Product: a studio for animated series in any style");
    expect(
      rule("The plan in [docs/plan/MASTER.md](docs/plan/MASTER.md) is paused"),
    ).toBe("The plan in docs/plan/MASTER.md is paused");
    expect(
      rule("Use shadcn/ui; components live in `src/components/ui/`."),
    ).toBe("Use shadcn/ui; components live in src/components/ui/.");
    expect(rule("__Never__ push to main")).toBe("Never push to main");
    // Words that only look like markdown stay as they are.
    expect(rule("Run a*b and 2 * 3 in snake_case_names")).toBe(
      "Run a*b and 2 * 3 in snake_case_names",
    );
  });

  // Roei's note pane read "Before listing something as \`Harbor doesn't hav...".
  it("drops the backslash of an escaped mark", () => {
    const note = (text: string) =>
      ruleWords({
        text,
        source: { kind: "claude-memory", path: "/x/note.md", line: 1 },
      });
    expect(
      note("Before listing something as \\`Harbor doesn't have X\\`, check"),
    ).toBe("Before listing something as Harbor doesn't have X, check");
    expect(note("Costs 2 \\* 3 \\[not a link\\]")).toBe(
      "Costs 2 * 3 [not a link]",
    );
    expect(note("A real C:\\Users path")).toBe("A real C:\\Users path");
    // Needs you's short line is cut mid-span, leaving one backtick.
    expect(note('"run `npm run typecheck --work...')).toBe(
      '"run npm run typecheck --work...',
    );
  });
});

describe("colour says what an action does", () => {
  const guard = (mode: "block" | "ask") => ({
    type: "guardrail" as const,
    pattern: "npm install",
    message: "",
    repoId: null,
    mode,
  });
  const rule = { type: "harbor-rule" as const, text: "x", repoId: null };
  const edit = {
    type: "file-edit" as const,
    path: "/a/CLAUDE.md",
    before: "a",
    after: "b",
  };

  it("a block or a removal is stop, an ask is ask", () => {
    expect(optionMeaning({ id: "block", changes: [guard("block")] })).toBe(
      "stop",
    );
    expect(optionMeaning({ id: "ask", changes: [guard("ask")] })).toBe("ask");
    expect(optionMeaning({ id: "remove", changes: [edit] })).toBe("stop");
    expect(
      optionMeaning({
        id: "x",
        changes: [{ type: "file-delete", path: "/a/m.md" }],
      }),
    ).toBe("stop");
  });

  it("only new Harbor rules is share; an edit or nothing is plain", () => {
    expect(optionMeaning({ id: "send", changes: [rule, rule] })).toBe("share");
    expect(optionMeaning({ id: "cut", changes: [edit, rule] })).toBe("plain");
    // The share card writes its rules into the files other agents read.
    expect(optionMeaning({ id: "send", changes: [edit, rule] })).toBe("share");
    expect(
      optionMeaning({ id: "rule-only", changes: [{ type: "none" }] }),
    ).toBe("plain");
    expect(optionMeaning({ id: "keep", changes: [] })).toBe("plain");
  });

  it("only a rule agents keep breaking is red; every other kind is grey", () => {
    expect(kindTone("broken")).toBe("hold");
    expect(kindTone("conflict")).toBe("plain");
    expect(kindTone("double")).toBe("plain");
    expect(kindTone("share")).toBe("plain");
  });
});

describe("a new CLAUDE.md that brings in AGENTS.md", () => {
  const create = {
    type: "file-create" as const,
    path: "/Users/dev/code/shop-api/CLAUDE.md",
    text: "@AGENTS.md\n",
  };

  it("is written by the Harbor app, said as a new file, and shares rules with Claude", () => {
    const option = {
      id: "import",
      label: "Make Claude read AGENTS.md",
      detail: "",
      suggested: true,
      changes: [create],
    };
    expect(optionWritesFiles(option)).toBe(true);
    expect(describeChanges([create], ["shop-api"])).toEqual([
      "shop-api/CLAUDE.md new",
    ]);
    expect(optionMeaning(option)).toBe("share");
  });

  it("missed and cut are grey, not alarms", () => {
    expect(kindTone("missed")).toBe("plain");
    expect(kindTone("cut")).toBe("plain");
  });
});

describe("partLabel", () => {
  it("never shows a tool server's generated id", () => {
    expect(partLabel("93089486-42cd-4c1f-9b3e-2a7d1c0e5f61 tools")).toBe(
      "A tool server",
    );
    expect(partLabel("posthog tools")).toBe("posthog tools");
    expect(partLabel("MCP tool lists")).toBe("Tools it can use");
  });
});
