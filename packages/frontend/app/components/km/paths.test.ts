// Knowledge's addresses (KNOWLEDGE_UX_REDESIGN_PLAN, R1): one page with a tab
// per type, and every old module link landing on it with its query kept.
import { describe, expect, it } from "vitest";

import { typeAt } from "./manager";
import {
  fileWhere,
  graphPath,
  KM_NAMES,
  KM_PATHS,
  knowledgePath,
  missingPath,
  moduleRedirect,
  placePath,
  skillsPath,
} from "./paths";

describe("each type on its Knowledge tab", () => {
  it.each([
    [null, "/knowledge"],
    ["instructions", "/knowledge"],
    ["learnings", "/knowledge?type=learnings"],
    ["notes", "/knowledge?type=notes"],
    ["skills", "/knowledge?type=skills"],
  ] as const)("%s is at %s", (type, to) => {
    expect(knowledgePath(type)).toBe(to);
  });

  it("sends an old Graph view to Knowledge's Graph view, its filters and type kept", () => {
    const at = (search: string, type: Parameters<typeof graphPath>[1]) =>
      graphPath(new URLSearchParams(search), type);
    expect(at("view=graph&agent=codex&item=r1", "instructions")).toBe(
      "/knowledge?view=graph&agent=codex&type=instructions",
    );
    expect(at("view=graph", "notes")).toBe("/knowledge?view=graph&type=notes");
    expect(at("", null)).toBe("/knowledge?view=graph");
  });

  it("narrows Knowledge to a place, an agent's misses, or a filter of skills", () => {
    expect(placePath("web", "notes")).toBe("/knowledge?type=notes&repo=web");
    expect(placePath("everywhere", "instructions")).toBe(
      "/knowledge?repo=everywhere",
    );
    expect(missingPath("codex", "harbor")).toBe(
      "/knowledge?missing=codex&repo=harbor",
    );
    expect(skillsPath({ agent: "claude", repoId: "web", unused: true })).toBe(
      "/knowledge?type=skills&agent=claude&repo=web&unused=1",
    );
    expect(skillsPath({})).toBe("/knowledge?type=skills");
  });

  it("names the sidebar's rows and their addresses", () => {
    expect(KM_PATHS.overview).toBe("/fix");
    expect(KM_PATHS.needs).toBe("/fix");
    expect(KM_PATHS.history).toBe("/changes");
    expect(KM_NAMES.overview).toBe("To fix");
    expect(KM_NAMES.needs).toBe("To fix");
    expect(KM_NAMES.learnings).toBe("Learnings");
    expect(KM_NAMES.instructions).toBe("Rules files");
    expect(KM_NAMES.memory).toBe("Agent memory");
    expect(KM_NAMES.history).toBe("Changes");
    expect(KM_NAMES.blocked).toBe("Blocked commands");
  });
});

describe("old /instructions and /memory links", () => {
  it.each([
    ["", "/knowledge"],
    ["?agent=codex&item=r1", "/knowledge?agent=codex&item=r1"],
    ["?type=instructions&repo=web", "/knowledge?repo=web"],
    [
      "?type=notes&repo=web&view=graph",
      "/knowledge?view=graph&type=notes&repo=web",
    ],
    ["?type=harbor", "/knowledge?type=learnings"],
    ["?type=rules", "/knowledge"],
    ["?type=skills&view=graph", "/knowledge?type=skills"],
    ["?view=graph", "/knowledge?view=graph"],
    ["?type=nonsense", "/knowledge"],
  ])("%s lands on %s", (search, to) => {
    expect(moduleRedirect(search)).toBe(to);
  });

  it("opens a note's own link on Agent memory, a learning's on Learnings", () => {
    expect(moduleRedirect("?item=n1", "notes")).toBe(
      "/knowledge?item=n1&type=notes",
    );
    expect(moduleRedirect("?item=h1", "learnings")).toBe(
      "/knowledge?item=h1&type=learnings",
    );
  });
});

describe("the type an address shows", () => {
  const at = (path: string, search = ""): string | null =>
    typeAt(path, new URLSearchParams(search));

  it("reads the old module first, then ?type=, with Rules files as Knowledge's default", () => {
    expect(at("/memory")).toBe("notes");
    expect(at("/memory", "type=harbor")).toBe("notes");
    expect(at("/instructions")).toBe("instructions");
    expect(at("/instructions/")).toBe("instructions");
    expect(at("/instructions", "type=harbor")).toBe("learnings");
    expect(at("/knowledge", "type=harbor")).toBe("learnings");
    expect(at("/knowledge", "type=rules")).toBe("instructions");
    expect(at("/knowledge", "type=notes")).toBe("notes");
    expect(at("/knowledge")).toBe("instructions");
    expect(at("/other")).toBeNull();
  });
});

describe("fileWhere", () => {
  it("tells two copies of one rule apart by their file", () => {
    expect(fileWhere("/Users/dev/code/shop-api/.cursor/rules/style.mdc")).toBe(
      "style.mdc",
    );
    expect(fileWhere("/Users/dev/code/shop-api/CLAUDE.md")).toBe("CLAUDE.md");
    expect(fileWhere("/Users/dev/.config/opencode/AGENTS.md")).toBe(
      "~/.config/opencode/AGENTS.md",
    );
    expect(fileWhere("/home/dev/.claude/CLAUDE.md")).toBe(
      "~/.claude/CLAUDE.md",
    );
  });
});
