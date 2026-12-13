import { describe, expect, it } from "vitest";

import type { KnowledgeItem } from "@/lib/api/knowledge-contract";

import {
  countFolderMemory,
  firstLine,
  otherChatLearnings,
} from "./folder-memory";

function item(
  id: string,
  kind: KnowledgeItem["source"]["kind"],
  repoId: string | null,
  loadedBy: KnowledgeItem["loadedBy"],
  text = `- ${id}: a rule long enough to show`,
): KnowledgeItem {
  return {
    id,
    text,
    source: { kind, path: `/x/${id}`, line: 1 },
    repoId,
    loadedBy,
    heading: null,
    writtenAt: null,
  };
}

describe("countFolderMemory", () => {
  it("counts what the agent loads here, Harbor's own rules first", () => {
    const items = [
      item("a", "claude-md", "r1", ["claude"]),
      item("b", "global-claude-md", null, ["claude"]),
      item("c", "harbor", "r1", []),
      item("d", "claude-memory", "r1", ["claude"]),
      item("e", "agents-md", "r1", ["codex"]),
      item("f", "claude-md", "r2", ["claude"]),
      item("g", "skill", "r1", ["claude"]),
    ];
    const memory = countFolderMemory(items, "r1", "harbor", "claude");
    expect(memory).toMatchObject({ project: "harbor", rules: 3, notes: 1 });
    expect(memory.sample[0]).toBe("c: a rule long enough to show");
  });
});

describe("firstLine", () => {
  it("keeps a rule's first words, without its marks", () => {
    expect(firstLine("\n## **Use pnpm** here\nmore")).toBe("Use pnpm here");
    expect(firstLine("1. never push")).toBe("never push");
  });
});

describe("countFolderMemory lines", () => {
  it("lists every rule's first line, in the sample's order", () => {
    const items = [
      item("a", "claude-md", "r1", ["codex"], "- short"),
      item("b", "harbor", null, []),
      item("c", "agents-md", "r1", ["codex"]),
      item("d", "codex-memory", "r1", ["codex"]),
    ];
    const memory = countFolderMemory(items, "r1", "harbor", "codex");
    expect(memory.repoId).toBe("r1");
    expect(memory.rules).toBe(3);
    expect(memory.lines).toEqual([
      "b: a rule long enough to show",
      "short",
      "c: a rule long enough to show",
    ]);
    expect(memory.sample).toEqual([
      "b: a rule long enough to show",
      "c: a rule long enough to show",
    ]);
  });
});

describe("otherChatLearnings", () => {
  function learning(
    id: string,
    repoId: string | null,
    writtenAt: string | null,
    text = `${id} rule`,
  ): KnowledgeItem {
    return {
      ...item(id, "harbor", repoId, ["claude"], text),
      source: { kind: "harbor", path: `harbor:rule-${id}`, line: null },
      writtenAt,
    };
  }

  it("keeps Harbor's rules for this project from other chats, newest first, at most three", () => {
    const items = [
      learning("old", "r1", "2026-12-01T10:00:00.000Z"),
      learning("mid", null, "2026-12-05T10:00:00.000Z"),
      learning("new", "r1", "2026-12-10T10:00:00.000Z"),
      learning("newer", "r1", "2026-12-11T09:00:00.000Z"),
      learning("other-project", "r2", "2026-12-11T10:00:00.000Z"),
      item("file", "claude-md", "r1", ["claude"]),
    ];
    expect(otherChatLearnings(items, "r1", []).map((l) => l.id)).toEqual([
      "newer",
      "new",
      "mid",
    ]);
  });

  it("leaves out what this chat learned, by the rule it became or its words", () => {
    const items = [
      learning("became", "r1", "2026-12-11T09:00:00.000Z"),
      learning("same words", "r1", "2026-12-11T08:00:00.000Z", "Use pnpm"),
      learning("kept", "r1", null),
    ];
    const here = [
      { text: "x", rule: { type: "convention" as const, id: "rule-became" } },
      { text: "Use pnpm", rule: null },
    ];
    expect(otherChatLearnings(items, "r1", here)).toEqual([
      { id: "kept", text: "kept rule", at: null, ruleId: "rule-kept" },
    ]);
  });
});

describe("countFolderMemory refs", () => {
  it("names the rule behind each line, Harbor's by its rule id and a file's by none", () => {
    const items = [
      {
        ...item("h1", "harbor", "r1", ["claude"], "Use pnpm, never npm"),
        source: { kind: "harbor" as const, path: "harbor:conv-1", line: null },
      },
      item("f1", "claude-md", "r1", ["claude"], "Run the tests first"),
    ];
    const memory = countFolderMemory(items, "r1", "harbor", "claude");
    expect(memory.lines).toHaveLength(2);
    expect(memory.refs).toEqual([
      { itemId: "h1", conventionId: "conv-1" },
      { itemId: "f1", conventionId: null },
    ]);
  });
});
