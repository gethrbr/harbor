import { describe, expect, it } from "vitest";

import type {
  KnowledgeItemView,
  SourceKind,
} from "@/lib/api/knowledge-contract";

import type { Band, BandPair } from "./copies";
import { bandAnswer, bandContents } from "./shared-rules-pane";

function row(
  id: string,
  text: string,
  repoId: string,
  kind: SourceKind = "claude-md",
  path = `/Users/me/${repoId}/${id}`,
): KnowledgeItemView {
  return {
    id,
    text,
    source: { kind, path, line: 1 },
    repoId,
    loadedBy: ["claude"],
    heading: null,
    writtenAt: null,
    topic: "Other",
    usedCount: null,
    brokenCount: 0,
  };
}

// A skill is one row per agent folder that holds it (`.claude/skills`,
// `.agents/skills`), so one skill in two projects makes four pairs.
const skill = (id: string, repo: string, folder: string): KnowledgeItemView =>
  row(
    id,
    "deploy: Ship it",
    repo,
    "skill",
    `/Users/me/${repo}/${folder}/skills/deploy/SKILL.md`,
  );
const skillPairs: BandPair[] = [
  [skill("ac", "api", ".claude"), skill("wc", "web", ".claude")],
  [skill("ac", "api", ".claude"), skill("wa", "web", ".agents")],
  [skill("aa", "api", ".agents"), skill("wc", "web", ".claude")],
  [skill("aa", "api", ".agents"), skill("wa", "web", ".agents")],
].map(([a, b]) => ({ a, b, kind: "same-words" }));

const band: Band = {
  id: "api~web",
  from: "api",
  to: "web",
  rules: 1,
  skills: 1,
  disagree: 0,
  twice: 0,
  pairs: [
    {
      a: row("a1", "Use pnpm", "api"),
      b: row("w1", "Use pnpm", "web"),
      kind: "same-words",
    },
    // The same rule found twice is listed once.
    {
      a: row("a1", "Use pnpm", "api"),
      b: row("w9", "use pnpm ", "web"),
      kind: "same-words",
    },
    {
      a: row("a2", "Tabs not spaces", "api"),
      b: row("w2", "Use tabs, not spaces", "web"),
      kind: "similar",
    },
    // Both places hold both lines word for word: not a near match.
    {
      a: row("a3", "Capture lessons after corrections", "api"),
      b: row("w3", "Capture lessons after corrections", "web"),
      kind: "same-words",
    },
    {
      a: row("a4", "After any correction, capture the lesson", "api"),
      b: row("w4", "After any correction, capture the lesson", "web"),
      kind: "same-words",
    },
    {
      a: row("a3", "Capture lessons after corrections", "api"),
      b: row("w4", "After any correction, capture the lesson", "web"),
      kind: "similar",
    },
    ...skillPairs,
  ],
};

describe("the shared rules pane", () => {
  it("lists each rule and each skill once, and keeps near matches apart", () => {
    const contents = bandContents(band);
    expect(contents.same.map((p) => p.a.text)).toEqual([
      "Use pnpm",
      "Capture lessons after corrections",
      "After any correction, capture the lesson",
    ]);
    expect(contents.near.map((p) => p.a.id)).toEqual(["a2"]);
    expect(contents.skills).toEqual(["deploy"]);
    expect(contents.clashing).toEqual([]);
  });

  it("leads with the answer", () => {
    expect(bandAnswer("api", "web", bandContents(band))).toBe(
      "api and web share 3 rules and 1 skill.",
    );
    const clash: Band = {
      ...band,
      pairs: [
        {
          a: row("a1", "Use pnpm", "api"),
          b: row("w1", "Never pnpm", "web"),
          kind: "conflict",
        },
      ],
    };
    expect(bandAnswer("api", "web", bandContents(clash))).toBe(
      "api and web disagree on 1 rule.",
    );
  });
});
