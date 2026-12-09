/**
 * The page and `harbor` must sort, count and name things the same way. The
 * web app is built on its own (the server image copies only this package), so
 * the CLI keeps ports of the page's logic instead of importing it. This file
 * runs one fixture table through both and fails on any difference:
 *
 * - `manager.ts` (lists, places, readers, search, merge) and the CLI's
 *   `knowledge/merge.ts`;
 * - `who-gets-what.ts` and the CLI's `knowledge/reach.ts`;
 * - `copies.ts` (the import fix and the rules in three projects or more) and
 *   the CLI's `knowledge/copies.ts`;
 * - the matcher id `buildMatcher(draftFromMatcher(...))` gives, and the CLI's
 *   `guardrail-names.ts`.
 */
import { describe, expect, it } from "vitest";

import {
  buildMatcher,
  draftFromMatcher,
  type GuardrailMatcher,
} from "@/lib/api/guardrails";
import type {
  AgentId,
  KnowledgeItemView,
  SkillView,
} from "@/lib/api/knowledge-contract";

import * as copies from "./copies";
import * as manager from "./manager";
import { entryWroteFiles } from "./model";
import * as reach from "./who-gets-what";
import { namedMatcher } from "../../../../cli/src/guardrail-names";
import { wroteFiles } from "../../../../cli/src/knowledge/apply/write-through";
import * as cliCopies from "../../../../cli/src/knowledge/copies";
import * as cliMerge from "../../../../cli/src/knowledge/merge";
import * as cliReach from "../../../../cli/src/knowledge/reach";

const HOME = "/Users/me";

function row(
  id: string,
  text: string,
  kind: KnowledgeItemView["source"]["kind"],
  path: string,
  repoId: string | null,
  loadedBy: AgentId[],
  over: Partial<KnowledgeItemView> = {},
): KnowledgeItemView {
  return {
    id,
    text,
    source: { kind, path, line: 1 },
    repoId,
    loadedBy,
    heading: null,
    writtenAt: null,
    topic: "Tooling",
    usedCount: null,
    brokenCount: 0,
    ...over,
  };
}

const API = `${HOME}/code/api/CLAUDE.md`;
const API_AGENTS = `${HOME}/code/api/AGENTS.md`;
const WEB = `${HOME}/code/web/CLAUDE.md`;
const CLI = `${HOME}/code/cli/CLAUDE.md`;
const GLOBAL = `${HOME}/.claude/CLAUDE.md`;

/** Every kind of row the lists hold, with the cases each function branches on. */
const ITEMS: KnowledgeItemView[] = [
  row("a1", "Use pnpm.", "claude-md", API, "r-api", ["claude"]),
  row("a2", "Write tests first.", "claude-md", API, "r-api", ["claude"]),
  row("a3", "use   PNPM.", "agents-md", API_AGENTS, "r-api", ["codex"], {
    brokenCount: 2,
    topic: "Later topic",
  }),
  row("h1", "Use pnpm.", "harbor", "harbor", "r-api", []),
  row("w1", "Use pnpm!", "claude-md", WEB, "r-web", ["claude", "codex"]),
  row("w2", "Write tests first", "claude-md", WEB, "r-web", ["claude"], {
    onlyInFolder: ["codex"],
  }),
  row("w3", "Ship small.", "claude-md", WEB, "r-web", ["claude", "codex"]),
  row("c1", "Use pnpm.", "claude-md", CLI, "r-cli", ["claude"]),
  row("g1", "Answer in English.", "claude-md", GLOBAL, null, ["claude"], {
    importedBy: ["r-web"],
  }),
  row("g2", "Answer in English.", "harbor", "harbor", null, []),
  row(
    "n1",
    "The API runs on 4100.",
    "claude-memory",
    `${HOME}/.claude/projects/-Users-me-landifire/memory/port.md`,
    null,
    ["claude"],
  ),
  row(
    "n2",
    "Home note.",
    "claude-memory",
    `${HOME}/.claude/projects/-Users-me/memory/home.md`,
    null,
    ["claude"],
  ),
  row(
    "n3",
    "Use pnpm.",
    "codex-memory",
    `${HOME}/.codex/memories/x.md`,
    "r-api",
    ["codex"],
  ),
  row("s1", "cook", "skill", `${HOME}/.claude/skills/cook/SKILL.md`, null, [
    "claude",
  ]),
  row("o1", "Orphan line.", "claude-md", `${HOME}/old/CLAUDE.md`, null, []),
];

const AGENTS: AgentId[] = ["claude", "codex", "cursor"];
const PLACES = [
  null,
  "everywhere",
  "r-api",
  "r-web",
  "r-cli",
  "folder:landifire",
];

interface SkillOver {
  agent?: AgentId;
  name?: string;
  path?: string;
  plugin?: string | null;
  repoId?: string | null;
}

/** One skill, field by field: the two contracts mark different fields optional. */
const skill = (over: SkillOver): SkillView => ({
  agent: over.agent ?? "claude",
  name: over.name ?? "cook",
  source: "user",
  path: over.path ?? `${HOME}/.claude/skills/cook/SKILL.md`,
  plugin: over.plugin ?? null,
  repoId: over.repoId ?? null,
  tokens: 10,
  uses30: 0,
  override: null,
  description: null,
});

const SKILLS: SkillView[] = [
  skill({}),
  skill({ agent: "codex", path: `${HOME}/.codex/skills/cook/SKILL.md` }),
  skill({ name: "deploy", repoId: "r-api" }),
  skill({ name: "a", plugin: "posthog@market" }),
  skill({ name: "b", plugin: "posthog@market", agent: "codex" }),
];

/** The same skills as the CLI's contract types them; its optional fields differ, its rows do not. */
const CLI_SKILLS = SKILLS as unknown as Parameters<
  typeof cliReach.skillRows
>[0];

describe("the CLI sorts rules as the Knowledge page does", () => {
  it("kind, place, readers and search, row by row", () => {
    for (const item of ITEMS) {
      expect(cliMerge.kindOf(item.source.kind)).toBe(
        manager.kindOf(item.source.kind),
      );
      expect(cliMerge.placeOf(item)).toBe(manager.placeOf(item));
      expect(cliMerge.readersOf(item, AGENTS)).toEqual(
        manager.readersOf(item, AGENTS),
      );
      for (const place of PLACES) {
        if (place === null) continue;
        expect(cliMerge.inPlace(item, place)).toBe(
          manager.inPlace(item, place),
        );
      }
      for (const query of [
        "",
        "pnpm",
        "PNPM use",
        "tooling api",
        "r-web",
        "nothing",
      ]) {
        expect(cliMerge.matchesSearch(item, query)).toBe(
          manager.matchesSearch(item, query),
        );
      }
    }
  });

  it("merges the same rules into the same rows, lead first", () => {
    const page = manager.mergeRules(ITEMS);
    const cli = cliMerge.mergeRules(ITEMS);
    expect(cli.rules).toEqual(page.rules);
    expect([...cli.places]).toEqual([...page.places]);
    expect([...cli.ruleOf]).toEqual([...page.ruleOf]);
  });
});

describe("harbor instructions who counts as the Coverage page does", () => {
  it("rules files, Harbor's rules, the reach numbers and skills, in every place", () => {
    for (const place of PLACES) {
      expect(cliReach.ruleFileRows(ITEMS, AGENTS, place)).toEqual(
        reach.ruleFileRows(ITEMS, AGENTS, place),
      );
      const cli = cliReach.ruleReach(ITEMS, AGENTS, place);
      const page = reach.ruleReach(ITEMS, AGENTS, place);
      expect(cli.total).toBe(page.total);
      expect([...cli.byAgent]).toEqual([...page.byAgent]);
      expect(cliReach.skillRows(CLI_SKILLS, AGENTS, place)).toEqual(
        reach.skillRows(SKILLS, AGENTS, place),
      );
    }
    for (const r of reach.skillRows(SKILLS, AGENTS, null)) {
      expect(cliReach.differs(r, AGENTS)).toBe(reach.differs(r, AGENTS));
      expect(cliReach.skillRowName(r.key)).toBe(reach.skillRowName(r.key));
    }
  });
});

describe("harbor instructions shared fixes as the Graph page does", () => {
  it("the same import fix for every two places, and the same rules in 3+ projects", () => {
    const places = ["everywhere", "r-api", "r-cli", "r-web"];
    for (const from of places) {
      for (const to of places) {
        if (from === to) continue;
        const band = {
          id: copies.bandId(from, to),
          from,
          to,
          pairs: [],
          rules: 0,
          skills: 0,
          disagree: 0,
          twice: 0,
        };
        expect(cliCopies.importFix({ from, to }, ITEMS)).toEqual(
          copies.importFix(band, ITEMS),
        );
      }
    }
    expect(cliCopies.wideCopies(ITEMS)).toEqual(copies.wideCopies(ITEMS));
    for (const item of ITEMS) {
      expect(cliCopies.copyPlaceOf(item)).toBe(copies.placeOf(item));
    }
  });

  it("writes what the page writes: the import first, then the copies out; or one Harbor rule", () => {
    const fix = cliCopies.importFixes(
      ITEMS,
      new Map([
        ["r-api", "api"],
        ["r-cli", "cli"],
        ["r-web", "web"],
      ]),
    )[0];
    expect(fix).toBeDefined();
    if (!fix) return;
    expect(copies.importWrite(fix)).toEqual({
      type: "many",
      writes: [
        {
          type: "add",
          text: fix.line,
          target: { kind: "file", path: fix.importer },
        },
        { type: "remove", items: fix.shared },
      ],
    });
    const [wide] = copies.wideCopies(ITEMS);
    expect(wide && copies.everyProjectWrite(wide)).toMatchObject({
      type: "relocate",
      to: { kind: "harbor", repoId: null },
    });
  });
});

describe("a drafted guardrail is named as the Guardrails page names it", () => {
  const MATCHERS: GuardrailMatcher[] = [
    { id: "", program: "git", argv: ["push"] },
    { id: "", program: "git", argv: ["push"], flags: ["--force", "-f"] },
    { id: "", program: "rm", flags: ["-rf"], argvContains: ["/"] },
    { id: "", program: "npm", argv: ["publish"], notArgv: ["--dry-run"] },
    { id: "", pathGlob: [".env*", "secrets/**"], tool: "Write" },
    { id: "", pathGlob: ["**/*.pem"], notPathGlob: ["test/**"] },
    { id: "", mcpTool: "execute_sql", writesSql: true },
    { id: "", mcpTool: "delete_*", mcpServer: "supabase" },
    {
      id: "",
      program: "a-very-long-program-name-that-goes-on",
      argv: Array.from({ length: 20 }, (_, n) => `argument-number-${n}`),
    },
  ] as GuardrailMatcher[];

  it("the same id and fields for every matcher in the table", () => {
    for (const matcher of MATCHERS) {
      const { id: _id, ...draft } = matcher as GuardrailMatcher & {
        id: string;
      };
      expect(namedMatcher(draft)).toEqual(
        buildMatcher(draftFromMatcher(matcher)),
      );
    }
  });
});

describe("Undo needs the Harbor app for the same History entries in both doors", () => {
  /** Every change type the contract has: a new one must be sorted here too. */
  const TYPES = [
    "file-edit",
    "file-delete",
    "file-create",
    "skill-setting",
    "plugin-setting",
    "skill-create",
    "skill-remove",
    "skill-move",
    "harbor-rule",
    "guardrail",
    "source",
    "agent",
  ] as const;

  it("one change of each type, and none", () => {
    expect(entryWroteFiles({ changes: [] })).toBe(wroteFiles({ changes: [] }));
    for (const type of TYPES) {
      const entry = { changes: [{ type } as never] };
      expect({ type, app: entryWroteFiles(entry) }).toEqual({
        type,
        app: wroteFiles(entry),
      });
    }
  });
});
