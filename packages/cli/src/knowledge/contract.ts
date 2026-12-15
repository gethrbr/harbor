/**
 * The knowledge manager's contract, as the CLI sees it.
 *
 * A plain-type mirror of `packages/backend/src/knowledge/contract.ts`, which is
 * the source of truth (zod schemas there). The scanner builds a
 * `KnowledgeSnapshot` and posts it to `POST /v1/knowledge/snapshot`.
 * `src/__tests__/knowledge-contract.test.ts` checks this mirror against the
 * shared fixtures in `packages/backend/src/knowledge/__fixtures__`, so change
 * all three mirrors and the fixtures together.
 */

export const AGENT_IDS = ['claude', 'codex', 'cursor', 'copilot', 'gemini', 'opencode', 'antigravity'] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const SOURCE_KINDS = [
  'claude-md',
  'agents-md',
  'cursor-rule',
  'cursorrules',
  'copilot-instructions',
  'copilot-path-instructions',
  'gemini-md',
  'windsurf-rules',
  'antigravity-rule',
  'global-claude-md',
  'global-agents-md',
  'claude-memory',
  'codex-memory',
  'skill',
  'harbor',
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/**
 * One rule: a bullet or a short paragraph from one file.
 *
 * `id` is the lowercase hex sha1 of `source.path + "\n" + normalized text`,
 * where the text is trimmed, runs of whitespace become one space, and it is
 * lowercased. The same text again in the same file is its own item, and its
 * 2nd, 3rd... occurrence hashes `source.path + "\n" + text + "\n" + n`, so the
 * first keeps the plain id. `loadedBy` lists only agents found on this Mac.
 */
export interface KnowledgeItem {
  id: string;
  text: string;
  /** `endLine` is set only when the item is wrapped over more than one line: its last line. */
  source: { kind: SourceKind; path: string; line: number | null; endLine?: number };
  /** Null for machine-wide items. */
  repoId: string | null;
  loadedBy: AgentId[];
  /** Nearest markdown heading, used for topics. */
  heading: string | null;
  /** File mtime, ISO. */
  writtenAt: string | null;
  /** File birth time, ISO: when the file was made. Absent where the file system keeps none. */
  addedAt?: string;
  /**
   * Agents that load this file only while working in its folder or below, and have
   * not done so in the scan's window (a nested AGENTS.md no Codex session reached).
   * They are not in `loadedBy`. Absent when there are none.
   */
  onlyInFolder?: AgentId[];
  /**
   * Other repos whose CLAUDE.md imports this file (`@path`): Claude Code reads it
   * there too. Only Claude Code follows imports, so no other agent reads it in
   * them. The item is listed once, under `repoId`. Absent when no other repo does.
   */
  importedBy?: string[];
  /**
   * A Claude memory note's kind, from its frontmatter `type:`: `feedback` (a correction
   * the person gave), `project` (status, goes stale), `reference` (a pointer), `user`
   * (who they are). Absent for any other item, or a note without a known kind.
   */
  memoryType?: MemoryType;
  /**
   * A Claude memory note: whether the lines of its folder's MEMORY.md that Claude Code
   * loads (the first 200) link to it, directly or through a note they link to. False
   * means Claude never sees it listed. Absent for any other item.
   */
  indexed?: boolean;
}

/** The kinds of note Claude Code's memory writes. */
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/** One run of a command that a rule forbids, found in past sessions. */
export interface CommandEvidence {
  itemId: string;
  command: string;
  at: string | null;
  sessionId: string;
  agent: AgentId;
  branch: string | null;
  /**
   * The sentence in the rule's text that forbids the command, as written, whitespace
   * collapsed, at most 200 characters. A memory note's item text is its title, so this
   * says which line of the note the run broke.
   */
  forbid?: string;
  /** The exact command the rule bans, flags included ("git add -A"): what a block stops. */
  banned?: string;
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
  /** The repo's git remote origin, or null when it has none. */
  origin?: string | null;
  /** Harbor is on here (`harbor init` or `bind`, the repo registry); absent from an older CLI. */
  connected?: boolean;
}

/** Agent sessions on this Mac in the last `days` days. */
export interface KnowledgeSessions {
  count: number;
  days: number;
  byAgent: Partial<Record<AgentId, number>>;
  /**
   * Sessions per repo id, per agent; only repos with one. A worktree counts for its repo.
   * Claude Code and Codex go by the transcript's cwd, Copilot by its VS Code workspace
   * folder, Cursor only where its project folder is the repo's own path (its transcripts
   * carry no cwd). Absent in older snapshots.
   */
  byRepo?: Record<string, Partial<Record<AgentId, number>>>;
  /** The newest of those sessions per repo id per agent (ISO, its transcript's last write). */
  lastAt?: Record<string, Partial<Record<AgentId, string>>>;
}

export interface KnowledgeSnapshot {
  version: 1;
  takenAt: string;
  /** Agents found on this Mac. One entry means one-agent mode. */
  agents: AgentId[];
  repos: KnowledgeRepo[];
  items: KnowledgeItem[];
  /** Runs of a command a rule forbids. */
  broken: CommandEvidence[];
  /** Found against `repoFacts` in the CLI. */
  stale: { itemId: string; reason: string }[];
  repoFacts: RepoFacts[];
  context: ContextCost[];
  sessions: KnowledgeSessions;
  /** The full text of every rules and memory file scanned (no skills, none over 64 KB), for file-edit diffs. */
  files?: { path: string; text: string }[];
  /** Every skill in a helper's skill list, one entry per helper that lists it. */
  skills?: SkillUse[];
  /**
   * The whole SKILL.md of each listed skill with a file (none over 64 KB), so the
   * Skills screen can show it and an edit is built on what the scan read.
   */
  skillFiles?: { path: string; text: string }[];
  /**
   * Tokens Claude Code gives its skill list: 1% of the context window its model
   * setting asks for (2,000, or 10,000 for a `[1m]` model). Absent without Claude Code.
   */
  skillListBudget?: number;
  /**
   * Bytes of AGENTS.md text Codex reads in one project, from the repo root down: its
   * `project_doc_max_bytes` setting (32768 by default). Absent without Codex.
   */
  codexDocMaxBytes?: number;
  /**
   * The rules file each agent found here reads in each project (`repoId`) and in
   * every project (null), there yet or not: where "Give" writes a rule when that
   * agent reads no file of the project. Cursor and Copilot have no null entry.
   */
  giveFiles?: GiveFile[];
  /** Rules and memory files found but not read: no items and no `files` entry for them. */
  skipped?: UnreadFile[];
  /**
   * Claude Code's skills by where they come from (each plugin, your own, each project's,
   * built-in), priced the way context-tax prices them: what they add to every turn,
   * against how often they were used. Absent without Claude Code.
   */
  skillSources?: SkillSourceCost[];
}

/**
 * One source of Claude Code skills: a plugin (`plugin` set; `repoId` set when only that
 * project turns it on), your own skills (`user`), one project's (`project`), or the ones
 * Claude Code ships (`built-in`).
 */
export interface SkillSourceCost {
  source: SkillUse['source'];
  plugin: string | null;
  repoId: string | null;
  /** Skills in Claude Code's list from this source. */
  skills: number;
  /** Uses of them in the last 30 days; null when Claude Code's chats do not cover the window. */
  uses30: number | null;
  /** What their rows in the skill list add to every Claude Code turn, as fitted. */
  tokensPerTurn: number;
  /**
   * Claude Code turns in the last 30 days where this list is sent (one project's only, for a
   * project source), where a person worked: Harbor's own runs in temp folders are left out.
   */
  turns30: number;
  /**
   * Tokens paid per use: `tokensPerTurn x turns30 / uses30`, as context-tax's ledger
   * (`perCall` there), because the list is sent on every turn whether or not a skill is used.
   * Null when there was no use, or uses were not measured. For ordering; not shown.
   */
  costPerUse: number | null;
  /** Claude Code chats in the last 30 days where this list is sent, counted as `turns30`. Absent from an older CLI. */
  chats30?: number;
  /**
   * What Claude Code reads before every message where this list is sent: the Tools page's
   * total for that project, or for a source every chat gets, the project Claude Code is used
   * in most. Absent when not measured.
   */
  readTokens?: number;
}

/**
 * A file the scan found and could not use: "not-text" holds a NUL byte or is not
 * valid UTF-8; "too-big" is over the read cap, and `bytes` is its size on disk.
 */
export interface UnreadFile {
  path: string;
  reason: 'not-text' | 'too-big';
  /** Size on disk, for "too-big"; else null. */
  bytes: number | null;
}

/**
 * Claude Code's `skillOverrides` values: "name-only" lists a skill without its
 * description, "user-invocable-only" hides it from the model but keeps /name,
 * "off" hides it from both.
 */
export const SKILL_OVERRIDES = ['on', 'name-only', 'user-invocable-only', 'off'] as const;
export type SkillOverride = (typeof SKILL_OVERRIDES)[number];

/** One skill in one helper's skill list, with what it costs there and how often it was used. */
export interface SkillUse {
  agent: AgentId;
  /** As the helper calls it: "pdf", or "plugin-name:skill" for a plugin skill. */
  name: string;
  /** "built-in": ships with the helper; counted, never turned off. */
  source: 'user' | 'project' | 'plugin' | 'built-in';
  /** The SKILL.md (or flat .md) path; `built-in:<name>` for a built-in skill. */
  path: string;
  /**
   * The SKILL.md's real path, when a link on the way makes it differ from `path`: a skill
   * folder linked in by `npx skills` (`.claude/skills/cook` to `.agents/skills/cook`), or a
   * linked SKILL.md or skills folder. Other agents may read that file too. Absent otherwise.
   */
  realPath?: string;
  /** "plugin@marketplace" as written in enabledPlugins, for a plugin skill; else null. */
  plugin: string | null;
  /** The repo whose sessions alone list it (its own skill, or a plugin only it turns on); else null. */
  repoId: string | null;
  /** Its row in the skill list, as fitted; the rows of one agent in one repo add up to that repo's "Skills list" part. */
  tokens: number;
  /**
   * Times the helper used it in the last 30 days: Skill tool calls whose input names it,
   * plus the person typing /name. Null when that helper's transcripts were not read or
   * cannot show skill use (so far Codex and Cursor), never 0 for "unknown".
   */
  uses30: number | null;
  /**
   * Its `skillOverrides` value now, null when none is set: from the user settings.json
   * for a user or built-in skill, and with the project's settings.json and
   * settings.local.json on top for a project skill. Always null for a plugin skill
   * (Claude Code ignores the setting there); absent for Codex and Cursor.
   */
  override?: SkillOverride | null;
  /**
   * True when Claude Code lists only the name: the description did not fit in the
   * skill list budget. Absent otherwise, and for Codex and Cursor.
   */
  descriptionCut?: boolean;
}

/** `file-edit` carries the full text of the file before and after. */
export type Change =
  | { type: 'file-edit'; path: string; before: string; after: string }
  | { type: 'file-delete'; path: string }
  /** A new CLAUDE.md beside a scanned AGENTS.md; nothing may be at `path` yet. */
  | { type: 'file-create'; path: string; text: string }
  | { type: 'harbor-rule'; text: string; repoId: string | null }
  | { type: 'guardrail'; pattern: string; message: string; repoId: string | null; mode: 'block' | 'ask' }
  /** `enabledPlugins[plugin]` in a Claude Code settings file; the desktop app writes it. */
  | { type: 'plugin-setting'; path: string; plugin: string; value: boolean | null; before: boolean | null }
  | { type: 'none' };

export const FINDING_KINDS = [
  'broken',
  'cost',
  'conflict',
  'share',
  'double',
  'stale',
  'memory-stale',
  'memory-old',
  'memory-unlisted',
  'missed',
  'cut',
  'unused',
  'dead-end',
  'learned',
  'plugin-unused',
] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export interface FindingOption {
  id: string;
  label: string;
  detail: string;
  suggested: boolean;
  changes: Change[];
  /** A file the app opens for the person to fix by hand; choosing it decides nothing. */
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

export type FindingStatus = 'open' | 'done' | 'skipped';

export interface Finding {
  id: string;
  kind: FindingKind;
  repoId: string | null;
  short: string;
  question: string;
  why: string;
  evidence: FindingEvidence[];
  proof: string | null;
  thinker: { by: 'local' | 'claude' | 'codex' | 'api-key'; calls: number } | null;
  options: FindingOption[];
  status: FindingStatus;
}

/** `POST /snapshot` answers how many findings the checks produced. */
export interface SnapshotResponse {
  findings: number;
}

/**
 * `GET /summary`: what First open and one-agent mode need. Before the first
 * scan `takenAt` is null, the lists empty and the counts zero.
 */
export interface KnowledgeSummary {
  takenAt: string | null;
  agents: AgentId[];
  repos: { id: string; name: string }[];
  sessions: KnowledgeSessions;
  items: number;
  findingsOpen: number;
  /** Measured tokens per prompt, averaged over the repos measured for each agent. */
  tokensPerPrompt: Partial<Record<AgentId, number>>;
  /**
   * The same once every open cut is made: a cut file counts as what it leaves, every part
   * Harbor cannot cut counts in full.
   */
  tokensAfterCut: Partial<Record<AgentId, number>>;
}

/**
 * `POST /findings/:id/decision`. `itemIds` narrows the option to those rules
 * (item ids from the finding's evidence); only `harbor-rule` changes can be
 * narrowed, and the `pick` option ("Let me pick") needs it.
 */
export interface DecisionBody {
  optionId: string;
  itemIds?: string[];
}

/** `PATCH /items/:id`: the rule's new text. */
export interface ItemEditBody {
  text: string;
  /** The same rule's other copies: one change writes them all, with one Undo. */
  alsoIds?: string[];
}

/**
 * A Harbor rule is edited by the server and recorded in History (`historyId`
 * set, `editId` null). A rule in a file comes back as one `file-edit` with an
 * `editId`; the app reports the write to `POST /items/edits/:editId/applied`
 * within an hour, or the edit expires.
 */
export interface ItemEditResponse {
  changes: Change[];
  historyId: string | null;
  editId: string | null;
}

/**
 * Where a rule goes. `harbor`: Harbor gives it to every agent, in one
 * project (`repoId`) or in all of them (null). `file`: a rules file the last
 * scan read, under its `## section` heading (added at the end when the
 * heading is missing), or at the end of the file.
 */
export type ItemTarget =
  | { kind: 'harbor'; repoId: string | null }
  | { kind: 'file'; path: string; section?: string };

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
  action: 'delete' | 'move';
  to?: ItemTarget;
}

/**
 * What `POST /items`, `DELETE /items/:id`, `POST /items/:id/move` and
 * `POST /items/bulk` answer, the same shape as `PATCH /items/:id`. Only
 * Harbor-side changes: made and recorded (`historyId` set, `editId` null).
 * With file changes: Harbor's side is made, `changes` is the file side (one
 * change per file) for the desktop app, which reports to
 * `POST /items/edits/:editId/applied`; that records one History entry, or
 * takes Harbor's side back when the app could not write.
 */
export interface ItemWriteResponse {
  changes: Change[];
  historyId: string | null;
  editId: string | null;
}

/**
 * Where `POST /items/relocate` sends rules: a place, Harbor in each rule's
 * own project (`own-project`, a move: the file line goes), every agent
 * (`every-agent`: the rule stays in its file and goes into a rules file each
 * other agent reads), or one agent (`agent`: a rules file of the project it
 * reads, made when there is none).
 */
export type RelocateTo =
  | ItemTarget
  | { kind: 'own-project' }
  | { kind: 'every-agent' }
  | { kind: 'agent'; agent: AgentId };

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

/** `GET /items`: an item with its subject and counts; `usedCount` null when not measured. */
export interface KnowledgeItemView extends KnowledgeItem {
  topic: string;
  usedCount: number | null;
  brokenCount: number;
  /** A note's words under its title, on one line: what its copy in Harbor says. Only when they differ. */
  said?: string;
}

/** `GET /skills`: a skill as the Skills screen shows it. */
export interface SkillView extends SkillUse {
  /** Its one-line description from the scan; null for a built-in skill. */
  description: string | null;
  /** Why Harbor cannot edit, move or remove it, in the person's words; null when it can. */
  readOnly: string | null;
  /** Why Harbor will not move or remove its folder (a linked skill), though it may edit it; null when it can. */
  folderLocked: string | null;
  /** A short hash of its SKILL.md text: copies with one version are the same file. */
  version?: string;
}

/** `GET /skills/file?path=`: one SKILL.md, whole. */
export interface SkillFileResponse {
  path: string;
  text: string;
}

/** `POST /skills/setting`: one Claude Code skill (its SKILL.md path) on or off. */
export interface SkillSettingBody {
  path: string;
  on: boolean;
}

/** `PATCH /skills/file`: a skill's SKILL.md, whole, with its new text. */
export interface SkillEditBody {
  path: string;
  text: string;
}

/** A Claude Code skill's folder name: lowercase letters, digits and single hyphens. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `POST /skills`: a new Claude Code skill in Everywhere (`repoId` null) or a project. */
export interface SkillCreateBody {
  name: string;
  description: string;
  body: string;
  repoId: string | null;
}

/** `POST /skills/remove`: the whole folder of this SKILL.md. */
export interface SkillRemoveBody {
  path: string;
}

/** `POST /skills/move`: the skill folder to Everywhere (null) or a project. */
export interface SkillMoveBody {
  path: string;
  repoId: string | null;
}

/** `POST /items/edits/:editId/applied` answers the History entry, or null when the write failed. */
export interface EditAppliedResponse {
  historyId: string | null;
}

/** `GET /items/edits/waiting`: the writes Harbor still waits to hear about. */
export interface WaitingEditsResponse {
  edits: { editId: string; createdAt: string; changes: Change[] }[];
}

/** `POST /history/:id/undo`: the Harbor side is undone; the file changes come back. */
export interface UndoResponse {
  changes: Change[];
  undoneAt: string;
}
