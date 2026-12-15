/**
 * The knowledge manager's contract, as the web app sees it.
 *
 * A plain-type mirror of `packages/backend/src/knowledge/contract.ts`, which is
 * the source of truth (zod schemas there). The routes are under
 * `/v1/knowledge`. `knowledge-contract.test.ts` checks this mirror against the
 * shared fixtures in `packages/backend/src/knowledge/__fixtures__`, so change
 * all three mirrors and the fixtures together.
 */

export const AGENT_IDS = [
  "claude",
  "codex",
  "cursor",
  "copilot",
  "gemini",
  "opencode",
  "antigravity",
] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const SOURCE_KINDS = [
  "claude-md",
  "agents-md",
  "cursor-rule",
  "cursorrules",
  "copilot-instructions",
  "copilot-path-instructions",
  "gemini-md",
  "windsurf-rules",
  "antigravity-rule",
  "global-claude-md",
  "global-agents-md",
  "claude-memory",
  "codex-memory",
  "skill",
  "harbor",
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/**
 * Claude Code's `skillOverrides` values: "name-only" lists a skill without
 * its description, "user-invocable-only" hides it from the model but keeps
 * /name, "off" hides it from both.
 */
export const SKILL_OVERRIDES = [
  "on",
  "name-only",
  "user-invocable-only",
  "off",
] as const;
export type SkillOverride = (typeof SKILL_OVERRIDES)[number];

// ===== The snapshot =====

/**
 * One rule: a bullet or a short paragraph from one file. Harbor's own rules
 * (`kind: "harbor"`) use the path `harbor:<rule id>` and a null line.
 * `loadedBy` lists only agents found on this Mac.
 */
export interface KnowledgeItem {
  id: string;
  text: string;
  source: { kind: SourceKind; path: string; line: number | null };
  /** Null for machine-wide items. */
  repoId: string | null;
  loadedBy: AgentId[];
  /** Nearest markdown heading, used for topics. */
  heading: string | null;
  /** File mtime, ISO. */
  writtenAt: string | null;
  /** When the file was made (its birth time). Absent where the file system keeps none, and from an older CLI. */
  addedAt?: string;
  /**
   * Agents that load this file only while working in its folder or below, and
   * have not done so in the scan's window (a nested AGENTS.md no Codex session
   * reached). They are not in `loadedBy`. Absent when there are none.
   */
  onlyInFolder?: AgentId[];
  /**
   * Other projects whose CLAUDE.md imports this file: Claude Code reads it
   * there too, and no other agent does. Listed once, under `repoId`. Absent
   * when no other project imports it, and from an older server.
   */
  importedBy?: string[];
  /**
   * A Claude memory note's kind, from its frontmatter `type:`. Absent for any
   * other item, a note without a known kind, or an older server.
   */
  memoryType?: MemoryType;
  /**
   * A Claude memory note: whether the MEMORY.md lines Claude Code loads link
   * to it, directly or through a note they link to. False means Claude never
   * sees it listed. Absent for any other item or an older server.
   */
  indexed?: boolean;
}

/** The kinds of note Claude Code's memory writes. */
export const MEMORY_TYPES = [
  "user",
  "feedback",
  "project",
  "reference",
] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/** One run of a command that a rule forbids, found in past sessions. */
export interface CommandEvidence {
  itemId: string;
  command: string;
  at: string | null;
  sessionId: string;
  agent: AgentId;
  branch: string | null;
  /** The sentence in the rule that forbids the command, at most 200 characters. */
  forbid?: string;
}

export interface RepoFacts {
  repoId: string;
  nodeVersion: string | null;
  engines: string | null;
  missingPaths: string[];
}

/** `measured: false` means `tokens` is unknown (MCP tool lists, for now). */
export interface ContextPart {
  label: string;
  path: string | null;
  tokens: number | null;
  measured: boolean;
}

export interface ContextCost {
  agent: AgentId;
  repoId: string;
  parts: ContextPart[];
}

/** A rules file one agent reads, there or not: see `giveFiles`. */
export interface GiveFile {
  agent: AgentId;
  repoId: string | null;
  path: string;
}

export interface KnowledgeRepo {
  id: string;
  name: string;
  path: string;
  /** The repo's normalized git remote, which finds its Space; null without one. */
  origin?: string | null;
  /** Harbor is on here (`harbor bind`); absent from an older CLI. */
  connected?: boolean;
}

/** Agent sessions on this Mac in the last `days` days. */
export interface KnowledgeSessions {
  count: number;
  days: number;
  byAgent: Partial<Record<AgentId, number>>;
  /**
   * Sessions per repo id, per agent; only repos with one. A worktree counts
   * for its repo. Cursor counts only where its project folder is the repo's
   * own path. Absent from older CLIs.
   */
  byRepo?: Record<string, Partial<Record<AgentId, number>>>;
  /** The newest of those sessions per repo id per agent, ISO. */
  lastAt?: Record<string, Partial<Record<AgentId, string>>>;
}

export interface KnowledgeSnapshot {
  version: 1;
  takenAt: string;
  /** Agents found on this Mac. One entry means one-agent mode. */
  agents: AgentId[];
  repos: KnowledgeRepo[];
  items: KnowledgeItem[];
  broken: CommandEvidence[];
  stale: { itemId: string; reason: string }[];
  repoFacts: RepoFacts[];
  context: ContextCost[];
  sessions: KnowledgeSessions;
  /** Full text of each scanned rules and memory file, for file-edit options. */
  files?: { path: string; text: string }[];
  /** Every skill each helper lists, with its use. Absent in older snapshots. */
  skills?: SkillUse[];
  /** The whole SKILL.md of each skill with a file, at most 64 KB each. */
  skillFiles?: { path: string; text: string }[];
  /**
   * Tokens Claude Code gives its skill list (1% of the context window its
   * model setting asks for). Absent when unknown.
   */
  skillListBudget?: number;
  /**
   * Bytes of AGENTS.md text Codex reads in one project, from the repo root
   * down (`project_doc_max_bytes`, 32768 by default). Absent without Codex.
   */
  codexDocMaxBytes?: number;
  /**
   * The rules file each agent reads in each project (`repoId`) and in every
   * project (null), there yet or not: where "Give" writes. Absent from an older CLI.
   */
  giveFiles?: GiveFile[];
  /** Claude Code's skills by where they come from, priced per use. Absent without Claude Code. */
  skillSources?: SkillSourceCost[];
}

/**
 * One source of Claude Code skills, priced the way context-tax prices it: a
 * plugin (`plugin` set; `repoId` set when only that project turns it on),
 * your own (`user`), one project's (`project`) or built-in. `costPerUse` is
 * `tokensPerTurn x turns30 / uses30`, null with no measured use.
 */
export interface SkillSourceCost {
  source: SkillUse["source"];
  plugin: string | null;
  repoId: string | null;
  skills: number;
  uses30: number | null;
  tokensPerTurn: number;
  turns30: number;
  costPerUse: number | null;
  /** Chats in 30 days where this list is sent; absent from an older CLI. */
  chats30?: number;
  /** What Claude Code reads before every message there; absent when not measured. */
  readTokens?: number;
}

/**
 * One skill one helper lists, and how often it was used. `path` is the
 * SKILL.md; `plugin` is `name@marketplace` for a plugin skill; `tokens` is its
 * row in the skill list. `uses30` counts uses in the last 30 days, null (never
 * 0) when that helper's chats were not read for all 30 days. `override` is its
 * `skillOverrides` value now, null when none is set. A `built-in` skill ships
 * with the helper: counted, never turned off.
 */
export interface SkillUse {
  agent: AgentId;
  name: string;
  source: "user" | "project" | "plugin" | "built-in";
  path: string;
  /**
   * The SKILL.md's real path when a link on the way makes it differ from
   * `path` (`npx skills` links `.claude/skills/<name>` to
   * `.agents/skills/<name>`). Other agents may read that file too.
   */
  realPath?: string;
  plugin: string | null;
  repoId: string | null;
  tokens: number;
  uses30: number | null;
  override?: SkillOverride | null;
  /** Claude Code lists only the name: the description did not fit in the list budget. */
  descriptionCut?: boolean;
}

/**
 * `GET /skills`: a skill as the Skills screen shows it, with its one-line
 * description from the scan (null for a built-in skill, which has no file).
 */
export interface SkillView extends SkillUse {
  description: string | null;
  /**
   * Why Harbor cannot edit, move or remove this skill, in words for the
   * person; null when it can. Absent from an older server.
   */
  readOnly?: string | null;
  /**
   * Why Harbor will not move or remove this skill's folder, though it may
   * edit its SKILL.md (a linked skill); null when it can. Absent from an
   * older server.
   */
  folderLocked?: string | null;
  /** A short hash of its SKILL.md text: copies with one version are the same file. */
  version?: string;
}

/** `GET /skills/file?path=`: a skill's whole SKILL.md, as the last scan read it. */
export interface SkillFileResponse {
  path: string;
  text: string;
}

/** `PATCH /skills/file`: a skill's SKILL.md, whole, with its new text. */
export interface SkillEditBody {
  path: string;
  text: string;
}

/**
 * `POST /skills`: a new Claude Code skill, written as
 * `<place>/.claude/skills/<name>/SKILL.md`. `repoId` null is Everywhere.
 */
export interface SkillCreateBody {
  name: string;
  description: string;
  body: string;
  repoId: string | null;
}

/** `POST /skills/remove`: the whole skill folder of this SKILL.md. */
export interface SkillRemoveBody {
  path: string;
}

/** `POST /skills/move`: the skill's folder goes to Everywhere (null) or a project. */
export interface SkillMoveBody {
  path: string;
  repoId: string | null;
}

/** A Claude Code skill's folder name: lowercase letters, digits and hyphens. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The biggest SKILL.md Harbor writes, in characters. */
export const SKILL_TEXT_MAX = 60_000;

/**
 * `POST /skills/setting`: turn one Claude Code skill (its SKILL.md `path`) on
 * or off. Answers an `ItemWriteResponse`: one `skill-setting` change for the
 * Harbor app, reported to `POST /items/edits/:editId/applied`.
 */
export interface SkillSettingBody {
  path: string;
  on: boolean;
}

/**
 * `GET /summary`: First open and one-agent mode. Before the first scan it is
 * empty (`takenAt` null, empty lists, zeros), never a 404.
 */
export interface KnowledgeSummary {
  takenAt: string | null;
  agents: AgentId[];
  /** `connected`: Harbor is on there; absent when an older CLI made the scan. */
  repos: { id: string; name: string; connected?: boolean }[];
  sessions: KnowledgeSessions;
  items: number;
  findingsOpen: number;
  /** Measured parts summed, averaged over the agent's repos. */
  tokensPerPrompt: Partial<Record<AgentId, number>>;
  /** The same, once every open cut is made. */
  tokensAfterCut: Partial<Record<AgentId, number>>;
  /** Where Give writes for each agent, there yet or not. Absent from an older CLI's scan. */
  giveFiles?: GiveFile[];
}

// ===== Changes and findings =====

/** `file-edit` carries the full text of the file before and after. */
export type Change =
  | { type: "file-edit"; path: string; before: string; after: string }
  | { type: "file-delete"; path: string }
  /** A new rules file an agent reads (Give), or a CLAUDE.md beside an AGENTS.md; nothing may be at `path` yet. */
  | { type: "file-create"; path: string; text: string }
  | { type: "harbor-rule"; text: string; repoId: string | null }
  | {
      type: "guardrail";
      pattern: string;
      message: string;
      repoId: string | null;
      mode: "block" | "ask";
    }
  /**
   * Sets `skillOverrides[skill]` in a Claude Code settings file. `value` null
   * removes the entry; `before` is the value it replaces, null when none. The
   * desktop app writes it.
   */
  | {
      type: "skill-setting";
      path: string;
      skill: string;
      value: SkillOverride | null;
      before: SkillOverride | null;
    }
  /**
   * Sets `enabledPlugins[plugin]` ("name@marketplace") in a Claude Code
   * settings file. `value` null removes the entry; `before` is the value it
   * replaces, null when none. The desktop app writes it.
   */
  | {
      type: "plugin-setting";
      path: string;
      plugin: string;
      value: boolean | null;
      before: boolean | null;
    }
  /**
   * A skill's whole folder, named by its SKILL.md `path`: made with `text`,
   * taken away (the Harbor app keeps it for undo), or moved so its SKILL.md
   * is at `to`. The desktop app writes them.
   */
  | { type: "skill-create"; path: string; text: string }
  | { type: "skill-remove"; path: string }
  | { type: "skill-move"; path: string; to: string }
  | { type: "none" };

export const FINDING_KINDS = [
  "broken",
  "cost",
  "conflict",
  "share",
  "double",
  "stale",
  "memory-stale",
  "memory-old",
  "memory-unlisted",
  "missed",
  "cut",
  "unused",
  "dead-end",
  "learned",
  "plugin-unused",
] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export interface FindingOption {
  id: string;
  label: string;
  detail: string;
  suggested: boolean;
  changes: Change[];
  /**
   * A file the app opens for the person to fix by hand, in place of a
   * change: choosing it decides nothing, and the finding stays open.
   */
  open?: string;
}

export interface FindingEvidence {
  text: string;
  path: string | null;
  line: number | null;
  loadedBy?: AgentId[];
  note?: string;
  bad?: boolean;
}

export type FindingStatus = "open" | "done" | "skipped";

export interface Finding {
  id: string;
  kind: FindingKind;
  repoId: string | null;
  short: string;
  question: string;
  why: string;
  evidence: FindingEvidence[];
  proof: string | null;
  thinker: {
    by: "local" | "claude" | "codex" | "api-key";
    calls: number;
  } | null;
  options: FindingOption[];
  status: FindingStatus;
}

// ===== Route answers =====

/** `POST /snapshot`. */
export interface SnapshotResponse {
  findings: number;
}

/** `GET /items`. `usedCount` is null when it is not measured; never a guess. */
export interface KnowledgeItemView extends KnowledgeItem {
  topic: string;
  usedCount: number | null;
  brokenCount: number;
  /** A note's words under its title, on one line: what its copy in Harbor says. Only when they differ. */
  said?: string;
}

/** `POST /findings/:id/decision`. */
export interface DecisionBody {
  optionId: string;
  /**
   * Rules from the finding's evidence. Only `harbor-rule` changes narrow to
   * them; the `pick` option needs it.
   */
  itemIds?: string[];
}

/** File changes only; Harbor-side changes were applied by the server. */
export interface DecisionResponse {
  changes: Change[];
}

/** `POST /findings/:id/applied`. */
export interface AppliedBody {
  ok: boolean;
  error?: string;
}

/** `historyId` is null when the apply failed and nothing was recorded. */
export interface AppliedResponse {
  status: FindingStatus;
  historyId: string | null;
}

/** `PATCH /items/:id`. */
export interface ItemEditBody {
  text: string;
  /** The same rule's other copies: one change writes them all, with one Undo. */
  alsoIds?: string[];
}

/**
 * A Harbor rule is edited by the server: `changes` empty, `historyId` set,
 * `editId` null. A rule in a file comes back as one `file-edit` for the
 * Harbor app to write, with `historyId` null and an `editId` to report back.
 */
export interface ItemEditResponse {
  changes: Change[];
  historyId: string | null;
  editId: string | null;
}

/**
 * Where a rule goes. `harbor`: Harbor gives it to every AI helper, in one
 * project (`repoId`) or in all of them (null). `file`: a rules file the last
 * scan read, under its `## section` heading (added at the end when the
 * heading is missing), or at the end of the file.
 */
export type ItemTarget =
  | { kind: "harbor"; repoId: string | null }
  | { kind: "file"; path: string; section?: string };

/** `POST /items`: a new rule. */
export interface ItemCreateBody {
  text: string;
  target: ItemTarget;
}

/** `POST /items/:id/move`: the rule leaves where it is and goes to `to`. */
export interface ItemMoveBody {
  to: ItemTarget;
}

/** Most rules one bulk request may change. */
export const ITEM_BULK_MAX = 500;

/** `POST /items/bulk`: remove or move many rules as one change. `to` is required to move. */
export interface ItemBulkBody {
  ids: string[];
  action: "delete" | "move";
  to?: ItemTarget;
}

/**
 * What `POST /items`, `DELETE /items/:id`, `POST /items/:id/move` and
 * `POST /items/bulk` answer, the same as `PATCH /items/:id`. With only
 * Harbor-side changes the server made them and recorded them in History
 * (`historyId` set, `editId` null). With file changes, Harbor's side is
 * already made and `changes` holds the file side (at most one change per
 * file) for the desktop app to write; the app reports to
 * `POST /items/edits/:editId/applied`, which records one History entry for
 * the whole write. If the app could not write, Harbor's side is taken back.
 */
export type ItemWriteResponse = ItemEditResponse;

/**
 * Where `POST /items/relocate` sends rules: a place, Harbor in each rule's
 * own project (`own-project`, "Move to Learnings": the file line goes),
 * every agent (`every-agent`, "Give to every agent": the rule stays in its
 * file and goes into a rules file each other agent reads), or one agent
 * (`agent`: a rules file of the project it reads, made when there is none).
 */
export type RelocateTo =
  | ItemTarget
  | { kind: "own-project" }
  | { kind: "every-agent" }
  | { kind: "agent"; agent: AgentId };

/**
 * `POST /items/relocate`: give or move rules (ids of any of their places) as
 * one change and one History entry. `widen: true` confirms that a folder's
 * rule may reach its whole project.
 */
export interface ItemRelocateBody {
  ids: string[];
  to: RelocateTo;
  widen?: boolean;
}

/** A folder's rule would reach its whole project: asked before anything is written. */
export interface WidenQuestion {
  folders: string[];
  message: string;
}

/**
 * `POST /items/relocate` answers an `ItemWriteResponse`, with where the rules
 * went and the History line. With `widen` set nothing was written: ask, then
 * send the same body with `widen: true`.
 */
export interface ItemRelocateResponse extends ItemWriteResponse {
  placed: ItemTarget[];
  summary: string;
  widen: WidenQuestion | null;
}

/** `POST /items/edits/:editId/applied` (body `AppliedBody`); null when the app could not write. */
export interface EditAppliedResponse {
  historyId: string | null;
}

/** `GET /items/edits/waiting`: the writes Harbor still waits to hear about. */
export interface WaitingEditsResponse {
  edits: { editId: string; createdAt: string; changes: Change[] }[];
}

/** `POST /history/:id/undo`: the entry's file undo, for the Harbor app. */
export interface UndoResponse {
  changes: Change[];
  undoneAt: string;
}

/** One row of `GET /cost`. */
export interface CostPartView extends ContextPart {
  /** Share of the part's rules used in the last 30 days, 0 to 100. Null when not measured. */
  usedPercent: number | null;
  findingId: string | null;
}

/** `GET /cost`. */
export interface CostResponse {
  agent: AgentId;
  repoId: string;
  parts: CostPartView[];
  /** What Harbor itself added to recent prompts. */
  harbor: {
    averageTokens: number | null;
    prompts: number;
    promptsWithNone: number;
  };
  /**
   * Tokens read before every message, now and once every open cut is made (a
   * cut file counts as what it leaves; parts Harbor cannot cut count in full).
   */
  cut: { before: number; after: number };
}

/** A Map corner: an agent with several agents, a source with one. */
export type MapCorner =
  | { type: "agent"; id: AgentId; label: string }
  | { type: "source"; id: SourceKind; label: string };

/** `GET /map`. */
export interface MapResponse {
  repoId: string | null;
  corners: MapCorner[];
  topics: { name: string; count: number }[];
  /** How many of a topic's items reach a corner. */
  coverage: { corner: string; topic: string; count: number }[];
  disagreements: {
    topic: string;
    corners: [string, string];
    findingId: string;
  }[];
}

/** One entry of `GET /history`. */
export interface HistoryEntry {
  id: string;
  at: string;
  findingId: string | null;
  summary: string;
  changes: Change[];
  /** File changes that reverse `changes`, in order. Harbor-side changes are undone by the server. */
  undo: Change[];
  undoneAt: string | null;
}

/** `__fixtures__/views.<mode>.json`: what the read routes answer for one mode. */
export interface KnowledgeViews {
  items: KnowledgeItemView[];
  cost: CostResponse[];
  map: MapResponse;
  history: HistoryEntry[];
}

/** The Electron preload bridge, `window.harbor`. Absent in a plain browser. */
export interface HarborBridge {
  scanNow(): Promise<void>;
  applyChanges(
    changes: Change[],
  ): Promise<{ ok: boolean; error?: string; cancelled?: true }>;
  /**
   * Write one To fix choice's files and tell Harbor how it went, from the app
   * itself, so leaving the page mid-way never loses the Changes row. `applied`
   * is Harbor's answer, or null when the app could not reach Harbor. Missing on
   * a desktop app older than this page.
   */
  applyFinding?(
    findingId: string,
    changes: Change[],
  ): Promise<{
    ok: boolean;
    error?: string;
    cancelled?: true;
    applied: { status: FindingStatus; historyId: string | null } | null;
  }>;
  undo(historyId: string): Promise<{ ok: boolean }>;
  /** Open a text file in the chosen code editor; anything else is shown in Finder. */
  openPath(path: string): void;
  /** Show a file in Finder. Missing on a desktop app older than this page. */
  revealPath?(path: string): void;
  /** The editors on this Mac and the one files open in ("Open files in"). */
  editors?(): Promise<EditorChoice | null>;
  setEditor?(name: string): Promise<EditorChoice | null>;
  /** The OS the app runs on (Node's `process.platform`). Missing on a desktop app older than this page. */
  readonly platform?: string;
}

/** The code editors found on this Mac, the default first, and the one in use. */
export interface EditorChoice {
  found: string[];
  chosen: string;
}
