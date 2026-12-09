/**
 * Test-only: the shared fixtures served through a fake `api`, the way the
 * stub routes answer them, plus a render helper with a fresh query client and
 * a router. Imported only by `*.test.tsx` files.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";

import {
  AGENT_IDS,
  type AgentId,
  type CostResponse,
  type Change,
  type Finding,
  type ItemRelocateBody,
  type ItemRelocateResponse,
  type ItemTarget,
  type KnowledgeSummary,
  type KnowledgeItemView,
  type KnowledgeViews,
  type SkillView,
} from "@/lib/api/knowledge-contract";

import { folderOf, giveTarget, kindOf, mergeRules } from "./manager";

const FIXTURES = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../backend/src/knowledge/__fixtures__",
);

type Mode = "multi" | "solo";

function read<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8")) as T;
}

export const fixtures = {
  findings: (mode: Mode): Finding[] => read<Finding[]>(`findings.${mode}.json`),
  summary: (mode: Mode): KnowledgeSummary =>
    read<KnowledgeSummary>(`summary.${mode}.json`),
  views: (mode: Mode): KnowledgeViews =>
    read<KnowledgeViews>(`views.${mode}.json`),
};

export interface Call {
  method: "get" | "post" | "patch" | "delete";
  url: string;
  body?: unknown;
}

/** What the server hands the Harbor app, as `isFileChange` in its store does. */
const isFile = (c: Change): boolean =>
  c.type === "file-edit" ||
  c.type === "file-delete" ||
  c.type === "file-create" ||
  c.type === "skill-setting" ||
  c.type === "skill-create" ||
  c.type === "skill-remove" ||
  c.type === "skill-move";

/** What axios rejects with on a 404, as far as the screens look at it. */
function notFound(url: string): Error {
  return Object.assign(new Error(`Request failed with status code 404`), {
    isAxiosError: true,
    response: { status: 404, data: { message: `No route ${url}` } },
  });
}

/**
 * Answers like `knowledge.controller.ts` does, and records every call. A
 * `get` for a route the server does not have rejects, so a test fails loudly.
 * `story` is the snapshot the server holds (four agents, or Claude Code
 * alone); a test may change it before rendering. `summary: false` answers
 * `GET /summary` with a 404, as an older app does.
 */
export function fakeApi({
  summary = true,
  story = "multi",
  findings: editFindings = (list) => list,
  cost: editCost = (cost) => cost,
  skills = [],
  skillFiles = {},
}: {
  summary?: boolean;
  story?: Mode;
  /** Changes the fixture findings for one test, for example to add an option. */
  findings?: (list: Finding[]) => Finding[];
  /** Changes the `GET /cost` answer for one test. */
  cost?: (cost: CostResponse) => CostResponse;
  /** `GET /skills`; the fixture snapshots list none. */
  skills?: SkillView[];
  /** `GET /skills/file`: each SKILL.md's text by its path; a missing one is a 404. */
  skillFiles?: Record<string, string>;
} = {}): {
  get: (
    url: string,
    config?: { params?: Record<string, string> },
  ) => Promise<{ data: unknown }>;
  post: (
    url: string,
    body: unknown,
    config?: { params?: Record<string, string> },
  ) => Promise<{ data: unknown }>;
  patch: (
    url: string,
    body: unknown,
    config?: { params?: Record<string, string> },
  ) => Promise<{ data: unknown }>;
  delete: (url: string) => Promise<{ data: unknown }>;
  calls: Call[];
  story: Mode;
} {
  const calls: Call[] = [];
  /** Cards Skip took off the list, as the server keeps them (`POST /findings/:id/skip`). */
  const skipped = new Set<string>();
  const fake = {
    calls,
    story,
    get: async (
      url: string,
      config?: { params?: Record<string, string> },
    ): Promise<{ data: unknown }> => {
      const mode = fake.story;
      calls.push({ method: "get", url });
      const views = fixtures.views(mode);
      if (url === "/knowledge/items") return { data: views.items };
      if (url === "/knowledge/findings")
        return {
          data: editFindings(fixtures.findings(mode)).map((f) =>
            skipped.has(f.id) ? { ...f, status: "skipped" as const } : f,
          ),
        };
      if (url === "/knowledge/history") return { data: views.history };
      if (url === "/knowledge/map") return { data: views.map };
      if (url === "/knowledge/skills") return { data: skills };
      if (url === "/knowledge/skills/file") {
        const wanted = config?.params?.path ?? "";
        const text = skillFiles[wanted];
        if (text === undefined) throw notFound(url);
        return { data: { path: wanted, text } };
      }
      if (url === "/knowledge/summary") {
        if (!summary) throw notFound(url);
        return { data: fixtures.summary(mode) };
      }
      if (url === "/knowledge/cost") {
        const agent = config?.params?.agent ?? views.cost[0].agent;
        return {
          data: editCost(
            views.cost.find((c) => c.agent === agent) ?? views.cost[0],
          ),
        };
      }
      throw new Error(`fakeApi: no GET ${url}`);
    },
    post: async (url: string, body: unknown): Promise<{ data: unknown }> => {
      const mode = fake.story;
      calls.push({ method: "post", url, body });
      const skip = url.match(/^\/knowledge\/findings\/([^/]+)\/skip$/);
      if (skip) {
        const id = decodeURIComponent(skip[1]);
        const { skipped: on } = body as { skipped?: boolean };
        if (typeof on !== "boolean") {
          throw new Error("fakeApi: 400, skip needs {skipped}");
        }
        if (on) skipped.add(id);
        else skipped.delete(id);
        return { data: { status: on ? "skipped" : "open" } };
      }
      const undo = url.match(/^\/knowledge\/history\/([^/]+)\/undo$/);
      if (undo) {
        const entry = fixtures
          .views(mode)
          .history.find((h) => h.id === decodeURIComponent(undo[1]));
        return {
          data: {
            changes: entry?.undo ?? [],
            undoneAt: "2026-12-06T12:00:00.000Z",
          },
        };
      }
      const edit = url.match(/^\/knowledge\/items\/edits\/([^/]+)\/applied$/);
      if (edit) {
        const { ok } = body as { ok: boolean };
        return { data: { historyId: ok ? `h-edit-${edit[1]}` : null } };
      }
      if (url === "/knowledge/skills/setting") {
        const { path: skillPath, on } = body as { path?: string; on?: boolean };
        const skill = skills.find((s) => s.path === skillPath);
        if (!skill || typeof on !== "boolean") {
          throw new Error("fakeApi: 400, skills/setting needs {path, on}");
        }
        const root = skill.path.slice(0, skill.path.lastIndexOf("/skills/"));
        const file = `${root}/${skill.source === "user" ? "settings.json" : "settings.local.json"}`;
        return {
          data: {
            changes: [
              {
                type: "skill-setting",
                path: file,
                skill: skill.name,
                value: on ? null : "off",
                before: skill.override ?? null,
              },
            ],
            historyId: null,
            editId: "e-skill",
          },
        };
      }
      const skillAnswer = skillWrite(url, body, skills);
      if (skillAnswer) return { data: skillAnswer };
      // The manager's writes, answered as S2's routes do: a Harbor-only
      // write is done by the server; one that touches a file answers the edit
      // for the app. A body S2's schemas would refuse is a 400 here too.
      const items = fixtures.views(mode).items;
      const byId = (id: string): KnowledgeItemView => {
        const item = items.find((i) => i.id === id);
        if (!item) throw new Error(`fakeApi: 404, no item ${id}`);
        return item;
      };
      const inFile = (i: KnowledgeItemView): string | null =>
        i.source.kind === "harbor" ? null : i.source.path;
      if (url === "/knowledge/items") {
        const { text, target } = body as { text?: string; target?: Target };
        if (!text?.trim() || !isTarget(target)) {
          throw new Error("fakeApi: 400, POST /items needs {text, target}");
        }
        return {
          data: itemWrite(target.kind === "file" ? target.path : null),
        };
      }
      if (url === "/knowledge/items/bulk") {
        const { ids, action, to } = body as {
          ids?: string[];
          action?: string;
          to?: Target;
        };
        if (!ids?.length || ids.length > 500) {
          throw new Error("fakeApi: 400, bulk needs 1 to 500 ids");
        }
        if (action !== "delete" && action !== "move") {
          throw new Error(`fakeApi: 400, bulk action ${String(action)}`);
        }
        if (action === "move" && !isTarget(to)) {
          throw new Error("fakeApi: 400, a bulk move needs to");
        }
        const file = ids
          .map(byId)
          .map(inFile)
          .find((p) => p !== null);
        return { data: itemWrite(file ?? null) };
      }
      if (url === "/knowledge/items/relocate") {
        // Read the list the screen reads, a test's extra rules included,
        // without counting it as the screen's own read.
        const before = calls.length;
        const all = (await fake.get("/knowledge/items"))
          .data as KnowledgeItemView[];
        calls.length = before;
        return { data: relocateAnswer(all, body) };
      }
      const move = url.match(/^\/knowledge\/items\/([^/]+)\/move$/);
      if (move) {
        const item = byId(decodeURIComponent(move[1]));
        const { to } = body as { to?: Target };
        if (!isTarget(to)) throw new Error("fakeApi: 400, move needs to");
        return {
          data: itemWrite(
            inFile(item) ?? (to.kind === "file" ? to.path : null),
          ),
        };
      }
      const match = url.match(
        /^\/knowledge\/findings\/([^/]+)\/(decision|applied)$/,
      );
      if (!match) throw new Error(`fakeApi: no POST ${url}`);
      const id = decodeURIComponent(match[1]);
      const finding = editFindings(fixtures.findings(mode)).find(
        (f) => f.id === id,
      );
      if (!finding) throw new Error(`fakeApi: no finding ${id}`);
      if (match[2] === "decision") {
        const { optionId, itemIds } = body as {
          optionId: string;
          itemIds?: string[];
        };
        const option = finding.options.find((o) => o.id === optionId);
        if (optionId === "pick" && !itemIds?.length) {
          throw new Error("fakeApi: pick without itemIds is a 400");
        }
        return { data: { changes: option?.changes.filter(isFile) ?? [] } };
      }
      const { ok } = body as { ok: boolean };
      return {
        data: ok
          ? { status: "done", historyId: `h-${id}` }
          : { status: "open", historyId: null },
      };
    },
    delete: async (url: string): Promise<{ data: unknown }> => {
      const mode = fake.story;
      calls.push({ method: "delete", url });
      const match = url.match(/^\/knowledge\/items\/([^/]+)$/);
      if (!match) throw new Error(`fakeApi: no DELETE ${url}`);
      const item = fixtures
        .views(mode)
        .items.find((i) => i.id === decodeURIComponent(match[1]));
      if (!item) throw new Error(`fakeApi: no item ${match[1]}`);
      return {
        data: itemWrite(
          item.source.kind === "harbor" ? null : item.source.path,
        ),
      };
    },
    patch: async (url: string, body: unknown): Promise<{ data: unknown }> => {
      const mode = fake.story;
      calls.push({ method: "patch", url, body });
      if (url === "/knowledge/skills/file") {
        const { path: file, text } = body as { path?: string; text?: string };
        const before = file === undefined ? undefined : skillFiles[file];
        if (before === undefined || typeof text !== "string") {
          throw new Error("fakeApi: 409, no text for this skill");
        }
        return {
          data: {
            changes: [{ type: "file-edit", path: file, before, after: text }],
            historyId: null,
            editId: "e-skill-edit",
          },
        };
      }
      const match = url.match(/^\/knowledge\/items\/([^/]+)$/);
      if (!match) throw new Error(`fakeApi: no PATCH ${url}`);
      const item = fixtures
        .views(mode)
        .items.find((i) => i.id === decodeURIComponent(match[1]));
      if (!item) throw new Error(`fakeApi: no item ${match[1]}`);
      const { text } = body as { text: string };
      if (item.source.kind === "harbor") {
        return {
          data: { changes: [], historyId: `h-${item.id}`, editId: null },
        };
      }
      return {
        data: {
          changes: [
            {
              type: "file-edit",
              path: item.source.path,
              before: item.text,
              after: text,
            },
          ],
          historyId: null,
          editId: "e1",
        },
      };
    },
  };
  return fake;
}

/** Where a new or moved skill's SKILL.md goes, as `skillPathIn` says. */
const HOME_SKILLS = "/Users/dev/.claude/skills";
const repoSkills = (repoId: string): string =>
  `/Users/dev/code/${repoId}/.claude/skills`;

interface SkillWriteAnswer {
  changes: Change[];
  historyId: null;
  editId: string;
}

/**
 * `POST /skills`, `/skills/remove`, `/skills/move`, answered as
 * `knowledge.service.ts` does: the folder change for the app and an editId.
 * Null for any other route.
 */
function skillWrite(
  url: string,
  body: unknown,
  skills: readonly SkillView[],
): SkillWriteAnswer | null {
  const answer = (change: Change, editId: string): SkillWriteAnswer => ({
    changes: [change],
    historyId: null,
    editId,
  });
  const known = (path: unknown): SkillView => {
    const skill = skills.find((s) => s.path === path);
    if (!skill || skill.readOnly) {
      throw new Error("fakeApi: 409, Harbor can't change this skill");
    }
    return skill;
  };
  if (url === "/knowledge/skills") {
    const {
      name,
      description,
      body: text,
      repoId,
    } = body as {
      name?: string;
      description?: string;
      body?: string;
      repoId?: string | null;
    };
    if (!name || !description?.trim() || repoId === undefined) {
      throw new Error(
        "fakeApi: 400, POST /skills needs a name and a description",
      );
    }
    const base = repoId === null ? HOME_SKILLS : repoSkills(repoId);
    return answer(
      {
        type: "skill-create",
        path: `${base}/${name}/SKILL.md`,
        text: `---\nname: ${name}\ndescription: ${description.trim()}\n---\n${text ? `\n${text}\n` : ""}`,
      },
      "e-skill-new",
    );
  }
  if (url === "/knowledge/skills/remove") {
    const skill = known((body as { path?: string }).path);
    return answer({ type: "skill-remove", path: skill.path }, "e-skill-remove");
  }
  if (url === "/knowledge/skills/move") {
    const { path: from, repoId } = body as {
      path?: string;
      repoId?: string | null;
    };
    const skill = known(from);
    if (repoId === undefined)
      throw new Error("fakeApi: 400, move needs repoId");
    const folder = skill.path.split("/").at(-2) ?? skill.name;
    const base = repoId === null ? HOME_SKILLS : repoSkills(repoId);
    return answer(
      {
        type: "skill-move",
        path: skill.path,
        to: `${base}/${folder}/SKILL.md`,
      },
      "e-skill-move",
    );
  }
  return null;
}

type Target =
  | { kind: "harbor"; repoId: string | null }
  | { kind: "file"; path: string; section?: string };

/** `itemTargetSchema`: harbor with a repoId (or null), or a file with a path. */
function isTarget(value: unknown): value is Target {
  if (typeof value !== "object" || value === null) return false;
  const t = value as Record<string, unknown>;
  if (t.kind === "harbor")
    return t.repoId === null || typeof t.repoId === "string";
  return t.kind === "file" && typeof t.path === "string" && t.path.length > 0;
}

/** A manager write's answer: Harbor's side done, or a file edit for the app. */
function itemWrite(path: string | null): {
  changes: { type: "file-edit"; path: string; before: string; after: string }[];
  historyId: string | null;
  editId: string | null;
} {
  if (path === null) return { changes: [], historyId: "h-items", editId: null };
  return {
    changes: [{ type: "file-edit", path, before: "before", after: "after" }],
    historyId: null,
    editId: "e2",
  };
}

/**
 * `POST /items/relocate`, answered the way the server's `relocate.ts`
 * decides (where an agent's copy goes, and whether a folder's rule asks
 * before it widens), from the manager's own helpers. A body the server's
 * schema refuses is a 400 here too.
 */
function relocateAnswer(
  all: readonly KnowledgeItemView[],
  body: unknown,
): ItemRelocateResponse {
  const { ids, to, widen } = body as Partial<ItemRelocateBody>;
  if (!ids?.length || ids.length > 500) {
    throw new Error("fakeApi: 400, relocate needs 1 to 500 ids");
  }
  const agentOk = (a: unknown): boolean =>
    typeof a === "string" && (AGENT_IDS as readonly string[]).includes(a);
  if (
    !to ||
    !(
      isTarget(to) ||
      to.kind === "own-project" ||
      to.kind === "every-agent" ||
      (to.kind === "agent" && agentOk(to.agent))
    )
  ) {
    throw new Error("fakeApi: 400, relocate needs a to");
  }
  const { rules, places, ruleOf } = mergeRules(all);
  const placesOf = (rule: KnowledgeItemView): readonly KnowledgeItemView[] =>
    places.get(rule.id) ?? [rule];
  const picked = [
    ...new Set(
      ids.map((id) => {
        if (!all.some((i) => i.id === id)) {
          throw new Error(`fakeApi: 404, no item ${id}`);
        }
        return ruleOf.get(id) ?? id;
      }),
    ),
  ].map((id) => rules.find((r) => r.id === id) as KnowledgeItemView);
  const placed: ItemTarget[] = [];
  const widening: KnowledgeItemView[] = [];
  for (const rule of picked) {
    // A give writes a file each agent reads, made when missing; never Harbor.
    const giveTo = (agent: AgentId): void => {
      const give = giveTarget(rule, agent, all, new Map(), placesOf(rule));
      if (give.kind === "none") return;
      placed.push({ kind: "file", path: give.path || give.label });
      if (!widening.includes(rule)) widening.push(rule);
    };
    if (to.kind === "agent") {
      giveTo(to.agent);
      if (placed.length === 0) {
        throw new Error("fakeApi: 400, that agent keeps no rules file there");
      }
      continue;
    }
    if (to.kind === "every-agent") {
      const reads = new Set(placesOf(rule).flatMap((p) => p.loadedBy));
      for (const agent of AGENT_IDS) if (!reads.has(agent)) giveTo(agent);
      continue;
    }
    if (to.kind === "own-project") {
      placed.push({ kind: "harbor", repoId: rule.repoId });
      widening.push(rule);
      continue;
    }
    placed.push(to);
    if (to.kind === "harbor") widening.push(rule);
  }
  const folders = [
    ...new Set(
      widening
        .flatMap(placesOf)
        .filter((p) => kindOf(p.source.kind) === "files")
        .map((p) => folderOf(p, all))
        .filter((f): f is string => f !== null),
    ),
  ];
  const unique = [
    ...new Map(placed.map((p) => [JSON.stringify(p), p])).values(),
  ];
  const summary = `Relocated ${picked.length}`;
  if (folders.length > 0 && widen !== true) {
    return {
      changes: [],
      historyId: null,
      editId: null,
      placed: unique,
      summary,
      widen: {
        folders,
        message:
          widening.length === 1
            ? `This rule was only for ${folders.join(", ")}. Every agent will now read it for the whole project.`
            : `Some of these rules were only for ${folders.join(", ")}. Every agent will now read them for the whole project.`,
      },
    };
  }
  const file =
    picked.flatMap(placesOf).find((p) => p.source.kind !== "harbor")?.source
      .path ??
    unique.find((p) => p.kind === "file")?.path ??
    null;
  return { ...itemWrite(file), placed: unique, summary, widen: null };
}

/** Render one screen at `path` inside a router and a fresh query client. */
export function renderAt(
  path: string,
  routes: { path: string; element: React.ReactNode }[],
  extra?: React.ReactNode,
): RenderResult {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          {routes.map((r) => (
            <Route key={r.path} path={r.path} element={r.element} />
          ))}
        </Routes>
        {extra}
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
