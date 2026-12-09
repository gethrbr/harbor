/**
 * The web app's mirror of the knowledge contract matches the shared fixtures.
 *
 * Each checker below is typed by the mirror's own interface, so the compiler
 * makes it name exactly the mirror's keys, and at run time it refuses a key
 * the fixture has and the mirror lacks. A field added to the backend contract
 * and the fixtures but not here fails this test.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  AGENT_IDS,
  type Change,
  type CommandEvidence,
  type ContextCost,
  type ContextPart,
  type CostPartView,
  type CostResponse,
  type Finding,
  type FindingEvidence,
  type FindingOption,
  FINDING_KINDS,
  type HistoryEntry,
  ITEM_BULK_MAX,
  type ItemBulkBody,
  type ItemCreateBody,
  type ItemMoveBody,
  type ItemTarget,
  type ItemWriteResponse,
  type KnowledgeItem,
  type KnowledgeItemView,
  type KnowledgeRepo,
  type KnowledgeSnapshot,
  type GiveFile,
  type KnowledgeSummary,
  type KnowledgeViews,
  type MapResponse,
  MEMORY_TYPES,
  type RepoFacts,
  SKILL_OVERRIDES,
  type SkillSourceCost,
  type SkillUse,
  SOURCE_KINDS,
} from "./knowledge-contract";

const FIXTURES = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../backend/src/knowledge/__fixtures__",
);

const read = (name: string): unknown =>
  JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8")) as unknown;

/** Returns the problems found at `at`; none means it matches. */
type Check = (value: unknown, at: string) => string[];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str: Check = (v, at) =>
  typeof v === "string" ? [] : [`${at}: not a string`];
const num: Check = (v, at) =>
  typeof v === "number" ? [] : [`${at}: not a number`];
const bool: Check = (v, at) =>
  typeof v === "boolean" ? [] : [`${at}: not a boolean`];
const nullable =
  (c: Check): Check =>
  (v, at) =>
    v === null ? [] : c(v, at);
const oneOf =
  (list: readonly unknown[]): Check =>
  (v, at) =>
    list.includes(v)
      ? []
      : [`${at}: ${JSON.stringify(v)} is not one of ${list.join(", ")}`];
const arr =
  (c: Check): Check =>
  (v, at) =>
    Array.isArray(v)
      ? v.flatMap((x, i) => c(x, `${at}[${i}]`))
      : [`${at}: not an array`];

/** Every key of `T` must have a check; `optional` lists the ones that may be absent. */
function obj<T>(
  spec: { [K in keyof Required<T>]: Check },
  optional: readonly (keyof T)[] = [],
): Check {
  const keys = Object.keys(spec);
  return (v, at) => {
    if (!isRecord(v)) return [`${at}: not an object`];
    const extra = Object.keys(v).filter((k) => !keys.includes(k));
    const problems = extra.map((k) => `${at}.${k}: not in the web mirror`);
    for (const key of keys) {
      if (!(key in v)) {
        if (!optional.includes(key as keyof T)) {
          problems.push(`${at}.${key}: missing`);
        }
        continue;
      }
      problems.push(...spec[key as keyof T](v[key], `${at}.${key}`));
    }
    return problems;
  };
}

const agent = oneOf(AGENT_IDS);

const itemSpec = {
  id: str,
  text: str,
  source: obj<KnowledgeItem["source"]>({
    kind: oneOf(SOURCE_KINDS),
    path: str,
    line: nullable(num),
  }),
  repoId: nullable(str),
  loadedBy: arr(agent),
  heading: nullable(str),
  writtenAt: nullable(str),
  addedAt: str,
  onlyInFolder: arr(agent),
  importedBy: arr(str),
  memoryType: oneOf(MEMORY_TYPES),
  indexed: bool,
};
const item = obj<KnowledgeItem>(itemSpec, [
  "addedAt",
  "onlyInFolder",
  "importedBy",
  "memoryType",
  "indexed",
]);

const contextPartSpec = {
  label: str,
  path: nullable(str),
  tokens: nullable(num),
  measured: bool,
};

const agentNumbers: Check = (v, at) =>
  isRecord(v)
    ? Object.entries(v).flatMap(([k, n]) => [
        ...agent(k, `${at} key`),
        ...num(n, `${at}.${k}`),
      ])
    : [`${at}: not an object`];

/** An object of repo id to `value`. */
const byRepoOf =
  (value: Check): Check =>
  (v, at) =>
    isRecord(v)
      ? Object.entries(v).flatMap(([k, n]) => value(n, `${at}.${k}`))
      : [`${at}: not an object`];

const agentStrings: Check = (v, at) =>
  isRecord(v)
    ? Object.entries(v).flatMap(([k, s]) => [
        ...agent(k, `${at} key`),
        ...str(s, `${at}.${k}`),
      ])
    : [`${at}: not an object`];

const sessionsCheck = obj<KnowledgeSnapshot["sessions"]>(
  {
    count: num,
    days: num,
    byAgent: agentNumbers,
    byRepo: byRepoOf(agentNumbers),
    lastAt: byRepoOf(agentStrings),
  },
  ["byRepo", "lastAt"],
);

const giveFileCheck = obj<GiveFile>({
  agent,
  repoId: nullable(str),
  path: str,
});

const snapshotCheck = obj<KnowledgeSnapshot>(
  {
    version: oneOf([1]),
    takenAt: str,
    agents: arr(agent),
    repos: arr(
      obj<KnowledgeRepo>(
        {
          id: str,
          name: str,
          path: str,
          origin: nullable(str),
          connected: bool,
        },
        ["origin", "connected"],
      ),
    ),
    items: arr(item),
    broken: arr(
      obj<CommandEvidence>(
        {
          itemId: str,
          command: str,
          at: nullable(str),
          sessionId: str,
          agent,
          branch: nullable(str),
          forbid: str,
        },
        ["forbid"],
      ),
    ),
    stale: arr(
      obj<KnowledgeSnapshot["stale"][number]>({ itemId: str, reason: str }),
    ),
    repoFacts: arr(
      obj<RepoFacts>({
        repoId: str,
        nodeVersion: nullable(str),
        engines: nullable(str),
        missingPaths: arr(str),
      }),
    ),
    context: arr(
      obj<ContextCost>({
        agent,
        repoId: str,
        parts: arr(obj<ContextPart>(contextPartSpec)),
      }),
    ),
    sessions: sessionsCheck,
    files: arr(
      obj<NonNullable<KnowledgeSnapshot["files"]>[number]>({
        path: str,
        text: str,
      }),
    ),
    skills: arr(
      obj<SkillUse>(
        {
          agent,
          name: str,
          source: oneOf(["user", "project", "plugin", "built-in"]),
          path: str,
          realPath: str,
          plugin: nullable(str),
          repoId: nullable(str),
          tokens: num,
          uses30: nullable(num),
          override: nullable(oneOf(SKILL_OVERRIDES)),
          descriptionCut: bool,
        },
        ["override", "realPath", "descriptionCut"],
      ),
    ),
    skillFiles: arr(
      obj<NonNullable<KnowledgeSnapshot["skillFiles"]>[number]>({
        path: str,
        text: str,
      }),
    ),
    skillListBudget: num,
    codexDocMaxBytes: num,
    giveFiles: arr(giveFileCheck),
    skillSources: arr(
      obj<SkillSourceCost>(
        {
          source: oneOf(["user", "project", "plugin", "built-in"]),
          plugin: nullable(str),
          repoId: nullable(str),
          skills: num,
          uses30: nullable(num),
          tokensPerTurn: num,
          turns30: num,
          costPerUse: nullable(num),
          chats30: num,
          readTokens: num,
        },
        ["chats30", "readTokens"],
      ),
    ),
  },
  [
    "files",
    "skills",
    "skillFiles",
    "skillListBudget",
    "codexDocMaxBytes",
    "giveFiles",
    "skillSources",
  ],
);

const summaryCheck = obj<KnowledgeSummary>(
  {
    takenAt: nullable(str),
    agents: arr(agent),
    repos: arr(
      obj<KnowledgeSummary["repos"][number]>(
        { id: str, name: str, connected: bool },
        ["connected"],
      ),
    ),
    sessions: sessionsCheck,
    items: num,
    findingsOpen: num,
    tokensPerPrompt: agentNumbers,
    tokensAfterCut: agentNumbers,
    giveFiles: arr(giveFileCheck),
  },
  ["giveFiles"],
);

type ChangeOf<T extends Change["type"]> = Extract<Change, { type: T }>;
const CHANGE_CHECKS: { [T in Change["type"]]: Check } = {
  "file-edit": obj<ChangeOf<"file-edit">>({
    type: str,
    path: str,
    before: str,
    after: str,
  }),
  "file-delete": obj<ChangeOf<"file-delete">>({ type: str, path: str }),
  "file-create": obj<ChangeOf<"file-create">>({
    type: str,
    path: str,
    text: str,
  }),
  "harbor-rule": obj<ChangeOf<"harbor-rule">>({
    type: str,
    text: str,
    repoId: nullable(str),
  }),
  guardrail: obj<ChangeOf<"guardrail">>({
    type: str,
    pattern: str,
    message: str,
    repoId: nullable(str),
    mode: oneOf(["block", "ask"]),
  }),
  "skill-setting": obj<ChangeOf<"skill-setting">>({
    type: str,
    path: str,
    skill: str,
    value: nullable(oneOf(SKILL_OVERRIDES)),
    before: nullable(oneOf(SKILL_OVERRIDES)),
  }),
  "plugin-setting": obj<ChangeOf<"plugin-setting">>({
    type: str,
    path: str,
    plugin: str,
    value: nullable(bool),
    before: nullable(bool),
  }),
  "skill-create": obj<ChangeOf<"skill-create">>({
    type: str,
    path: str,
    text: str,
  }),
  "skill-remove": obj<ChangeOf<"skill-remove">>({ type: str, path: str }),
  "skill-move": obj<ChangeOf<"skill-move">>({ type: str, path: str, to: str }),
  none: obj<ChangeOf<"none">>({ type: str }),
};
const change: Check = (v, at) => {
  if (!isRecord(v)) return [`${at}: not an object`];
  const check = CHANGE_CHECKS[v.type as Change["type"]];
  return check
    ? check(v, at)
    : [`${at}.type: ${String(v.type)} is not a change type`];
};

type TargetOf<K extends ItemTarget["kind"]> = Extract<ItemTarget, { kind: K }>;
const TARGET_CHECKS: { [K in ItemTarget["kind"]]: Check } = {
  harbor: obj<TargetOf<"harbor">>({ kind: str, repoId: nullable(str) }),
  file: obj<TargetOf<"file">>({ kind: str, path: str, section: str }, [
    "section",
  ]),
};
const itemTarget: Check = (v, at) => {
  if (!isRecord(v)) return [`${at}: not an object`];
  const check = TARGET_CHECKS[v.kind as ItemTarget["kind"]];
  return check
    ? check(v, at)
    : [`${at}.kind: ${String(v.kind)} is not a target kind`];
};
const itemCreateBody = obj<ItemCreateBody>({ text: str, target: itemTarget });
const itemMoveBody = obj<ItemMoveBody>({ to: itemTarget });
const itemBulkBody = obj<ItemBulkBody>(
  { ids: arr(str), action: oneOf(["delete", "move"]), to: itemTarget },
  ["to"],
);
const itemWriteResponse = obj<ItemWriteResponse>({
  changes: arr(change),
  historyId: nullable(str),
  editId: nullable(str),
});

const findingCheck = obj<Finding>({
  id: str,
  kind: oneOf(FINDING_KINDS),
  repoId: nullable(str),
  short: str,
  question: str,
  why: str,
  evidence: arr(
    obj<FindingEvidence>(
      {
        text: str,
        path: nullable(str),
        line: nullable(num),
        loadedBy: arr(agent),
        note: str,
        bad: bool,
      },
      ["loadedBy", "note", "bad"],
    ),
  ),
  proof: nullable(str),
  thinker: nullable(
    obj<NonNullable<Finding["thinker"]>>({
      by: oneOf(["local", "claude", "codex", "api-key"]),
      calls: num,
    }),
  ),
  options: arr(
    obj<FindingOption>(
      {
        id: str,
        label: str,
        detail: str,
        suggested: bool,
        changes: arr(change),
        open: str,
      },
      ["open"],
    ),
  ),
  status: oneOf(["open", "done", "skipped"]),
});

const corner: Check = (v, at) => {
  if (!isRecord(v)) return [`${at}: not an object`];
  const ids = v.type === "agent" ? AGENT_IDS : SOURCE_KINDS;
  return obj<{ type: string; id: string; label: string }>({
    type: oneOf(["agent", "source"]),
    id: oneOf(ids),
    label: str,
  })(v, at);
};

const viewsCheck = obj<KnowledgeViews>({
  items: arr(
    obj<KnowledgeItemView>(
      {
        ...itemSpec,
        topic: str,
        usedCount: nullable(num),
        brokenCount: num,
        said: str,
      },
      [
        "addedAt",
        "onlyInFolder",
        "importedBy",
        "memoryType",
        "indexed",
        "said",
      ],
    ),
  ),
  cost: arr(
    obj<CostResponse>({
      agent,
      repoId: str,
      parts: arr(
        obj<CostPartView>({
          ...contextPartSpec,
          usedPercent: nullable(num),
          findingId: nullable(str),
        }),
      ),
      harbor: obj<CostResponse["harbor"]>({
        averageTokens: nullable(num),
        prompts: num,
        promptsWithNone: num,
      }),
      cut: obj<CostResponse["cut"]>({ before: num, after: num }),
    }),
  ),
  map: obj<MapResponse>({
    repoId: nullable(str),
    corners: arr(corner),
    topics: arr(obj<MapResponse["topics"][number]>({ name: str, count: num })),
    coverage: arr(
      obj<MapResponse["coverage"][number]>({
        corner: str,
        topic: str,
        count: num,
      }),
    ),
    disagreements: arr(
      obj<MapResponse["disagreements"][number]>({
        topic: str,
        corners: (v, at) =>
          Array.isArray(v) && v.length === 2
            ? arr(str)(v, at)
            : [`${at}: not a pair`],
        findingId: str,
      }),
    ),
  }),
  history: arr(
    obj<HistoryEntry>({
      id: str,
      at: str,
      findingId: nullable(str),
      summary: str,
      changes: arr(change),
      undo: arr(change),
      undoneAt: nullable(str),
    }),
  ),
});

describe.each(["multi", "solo"])("knowledge contract fixtures (%s)", (mode) => {
  it("the snapshot matches the web mirror", () => {
    expect(snapshotCheck(read(`snapshot.${mode}.json`), "snapshot")).toEqual(
      [],
    );
  });

  it("the summary matches the web mirror", () => {
    expect(summaryCheck(read(`summary.${mode}.json`), "summary")).toEqual([]);
  });

  it("the findings match the web mirror", () => {
    expect(
      arr(findingCheck)(read(`findings.${mode}.json`), "findings"),
    ).toEqual([]);
  });

  it("the route views match the web mirror", () => {
    const views = read(`views.${mode}.json`);
    expect(viewsCheck(views, "views")).toEqual([]);
    const corners = (views as KnowledgeViews).map.corners;
    expect(
      corners.every((c) => c.type === (mode === "multi" ? "agent" : "source")),
    ).toBe(true);
  });
});

describe("the contract checker", () => {
  it("refuses a key the mirror does not have", () => {
    const snapshot = read("snapshot.solo.json") as Record<string, unknown>;
    expect(snapshotCheck({ ...snapshot, extra: true }, "snapshot")).toEqual([
      "snapshot.extra: not in the web mirror",
    ]);
  });

  // The fixtures carry no skills yet, so these run the skill pieces by hand.
  it("takes skills, the skill list budget and a skill-setting change", () => {
    const snapshot = read("snapshot.solo.json") as Record<string, unknown>;
    const skill = {
      agent: "claude",
      name: "review",
      source: "plugin",
      path: "/scratch/skills/review/SKILL.md",
      plugin: "review@market",
      repoId: null,
      tokens: 40,
      uses30: null,
    };
    expect(
      snapshotCheck(
        {
          ...snapshot,
          skills: [
            skill,
            { ...skill, source: "built-in", override: "name-only" },
          ],
          skillListBudget: 2000,
        },
        "snapshot",
      ),
    ).toEqual([]);
    expect(
      change(
        {
          type: "skill-setting",
          path: "/scratch/.claude/settings.json",
          skill: "review",
          value: "off",
          before: null,
        },
        "change",
      ),
    ).toEqual([]);
    expect(
      snapshotCheck(
        { ...snapshot, skills: [{ ...skill, override: "hidden" }] },
        "snapshot",
      ),
    ).toEqual([
      'snapshot.skills[0].override: "hidden" is not one of on, name-only, user-invocable-only, off',
    ]);
  });

  it("takes a plugin-setting change and the plugin-unused kind", () => {
    expect(
      change(
        {
          type: "plugin-setting",
          path: "/scratch/.claude/settings.json",
          plugin: "posthog@market",
          value: false,
          before: true,
        },
        "change",
      ),
    ).toEqual([]);
    expect(
      change(
        {
          type: "plugin-setting",
          path: "/scratch/.claude/settings.json",
          plugin: "posthog@market",
          value: "off",
          before: true,
        },
        "change",
      ),
    ).toEqual(["change.value: not a boolean"]);
    expect(FINDING_KINDS).toContain("plugin-unused");
  });
});

// No fixture holds request bodies, so these run the add, move and bulk shapes by hand.
describe("the rule write shapes", () => {
  const harbor = { kind: "harbor", repoId: null };
  const file = {
    kind: "file",
    path: "/scratch/shop-web/AGENTS.md",
    section: "Tooling",
  };

  it("take every target and body the backend takes", () => {
    expect(
      itemCreateBody({ text: "Use pnpm", target: harbor }, "create"),
    ).toEqual([]);
    expect(
      itemCreateBody(
        { text: "Use pnpm", target: { kind: "file", path: file.path } },
        "create",
      ),
    ).toEqual([]);
    expect(itemMoveBody({ to: file }, "move")).toEqual([]);
    expect(
      itemBulkBody({ ids: ["a", "b"], action: "move", to: harbor }, "bulk"),
    ).toEqual([]);
    expect(itemBulkBody({ ids: ["a"], action: "delete" }, "bulk")).toEqual([]);
    expect(
      itemWriteResponse(
        { changes: [{ type: "none" }], historyId: "h1", editId: null },
        "write",
      ),
    ).toEqual([]);
  });

  it("refuses a target kind or an action the mirror does not have", () => {
    expect(itemMoveBody({ to: { kind: "space", id: "x" } }, "move")).toEqual([
      "move.to.kind: space is not a target kind",
    ]);
    expect(itemBulkBody({ ids: ["a"], action: "copy" }, "bulk")).toEqual([
      'bulk.action: "copy" is not one of delete, move',
    ]);
  });

  it("caps a bulk request at the backend's limit", () => {
    const backend = readFileSync(
      path.join(FIXTURES, "..", "contract.ts"),
      "utf8",
    );
    expect(backend).toContain(`export const ITEM_BULK_MAX = ${ITEM_BULK_MAX};`);
  });
});
