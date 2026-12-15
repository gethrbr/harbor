/**
 * The knowledge manager's contract: what the CLI scanner posts, what the
 * checks produce, and what the `/v1/knowledge` routes answer.
 *
 * This file is the source of truth. `cli/src/knowledge/contract.ts` and
 * `frontend/app/lib/api/knowledge-contract.ts` mirror it as plain types, and
 * all three packages parse the shared fixtures in `./__fixtures__` in their
 * contract tests. Change it only together with both mirrors and the fixtures.
 */
import { z } from 'zod';

// ===== Shared vocabularies =====

export const AGENT_IDS = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'gemini',
  'opencode',
  'antigravity',
] as const;
export const agentIdSchema = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof agentIdSchema>;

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
export const sourceKindSchema = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof sourceKindSchema>;

/**
 * Claude Code's `skillOverrides` values: "name-only" lists a skill without
 * its description, "user-invocable-only" hides it from the model but keeps
 * /name, "off" hides it from both.
 */
export const SKILL_OVERRIDES = [
  'on',
  'name-only',
  'user-invocable-only',
  'off',
] as const;
export const skillOverrideSchema = z.enum(SKILL_OVERRIDES);
export type SkillOverride = z.infer<typeof skillOverrideSchema>;

/** ISO 8601 timestamp, with an offset or `Z`. */
const isoDate = z.iso.datetime({ offset: true });

/**
 * Sessions per repo id per agent, and the newest one's time; only repos with one.
 * Optional: older CLIs send neither.
 */
const sessionsByRepoShape = {
  byRepo: z
    .record(
      z.string().min(1),
      z.partialRecord(agentIdSchema, z.number().int().nonnegative())
    )
    .optional(),
  lastAt: z
    .record(z.string().min(1), z.partialRecord(agentIdSchema, isoDate))
    .optional(),
};

// ===== The snapshot the CLI posts =====

/**
 * One rule: a bullet or a short paragraph from one file.
 *
 * `id` is the lowercase hex sha1 of `source.path + "\n" + normalized text`,
 * where the text is trimmed, runs of whitespace become one space, and it is
 * lowercased. The same text again in the same file is its own item, and its
 * 2nd, 3rd... occurrence hashes `source.path + "\n" + text + "\n" + n`, so the
 * first keeps the plain id. Harbor's own rules (`kind: 'harbor'`) use the path
 * `harbor:<rule id>` and a null line.
 *
 * `loadedBy` lists only agents found on this Mac.
 */
/** The kinds of note Claude Code's memory writes. */
export const MEMORY_TYPES = [
  'user',
  'feedback',
  'project',
  'reference',
] as const;
export const memoryTypeSchema = z.enum(MEMORY_TYPES);
export type MemoryType = z.infer<typeof memoryTypeSchema>;

export const knowledgeItemSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  source: z.object({
    kind: sourceKindSchema,
    path: z.string().min(1),
    line: z.number().int().positive().nullable(),
    /** The last line of a rule that wraps onto more lines; left out when it fits on `line`. */
    endLine: z.number().int().positive().optional(),
  }),
  repoId: z.string().min(1).nullable(),
  loadedBy: z.array(agentIdSchema),
  heading: z.string().nullable(),
  writtenAt: isoDate.nullable(),
  /**
   * When the file was made (its birth time), so a list can say "Added Oct
   * 16". Absent where the file system keeps none, and from an older CLI.
   */
  addedAt: isoDate.optional(),
  /**
   * Agents that load this file only while working in its folder or below, and
   * have not done so in the scan's window (a nested AGENTS.md no Codex session
   * reached). They are not in `loadedBy`, so nothing counts the file as read
   * before every message for them. Absent when there are none.
   */
  onlyInFolder: z.array(agentIdSchema).optional(),
  /**
   * Other repos whose CLAUDE.md imports this file (`@path`): Claude Code reads
   * it there too, and no other agent does. The item is listed once, under
   * `repoId`. Absent when no other repo imports it, and from an older CLI.
   */
  importedBy: z.array(z.string().min(1)).optional(),
  /**
   * A Claude memory note's kind, from its frontmatter `type:`: `feedback` (a
   * correction the person gave), `project` (status, goes stale), `reference`
   * (a pointer), `user` (who they are). Absent for any other item, or a note
   * without a known kind.
   */
  memoryType: memoryTypeSchema.optional(),
  /**
   * A Claude memory note: whether the lines of its folder's MEMORY.md that
   * Claude Code loads (the first 200) link to it, directly or through a note
   * they link to. False means Claude never sees it listed. Absent for any
   * other item.
   */
  indexed: z.boolean().optional(),
  /**
   * A Harbor rule copied in from a repo's rules file (`harbor init`'s rules
   * import): the file's path in that repo, e.g. `CLAUDE.md`. The checks never
   * call it a second copy of the line it came from. Absent for anything else.
   */
  copiedFrom: z.string().min(1).optional(),
});
export type KnowledgeItem = z.infer<typeof knowledgeItemSchema>;

/** One run of a command that a rule forbids, found in past sessions. */
export const commandEvidenceSchema = z.object({
  itemId: z.string().min(1),
  command: z.string().min(1),
  at: isoDate.nullable(),
  sessionId: z.string().min(1),
  agent: agentIdSchema,
  branch: z.string().nullable(),
  /**
   * The sentence in the rule that forbids the command, as written (bold and
   * bullets unwrapped, at most 200 characters). A memory note's item text is
   * its title, and the forbid usually sits in its body. Optional so older
   * snapshots still parse.
   */
  forbid: z.string().max(200).optional(),
  /**
   * The exact command the rule bans, flags included ("git add -A"), as the
   * scanner matched it. A block stops this and nothing wider: rebuilt from
   * the runs it would be "git add", which stops every git add. Optional so
   * older snapshots still parse.
   */
  banned: z.string().min(1).max(200).optional(),
});
export type CommandEvidence = z.infer<typeof commandEvidenceSchema>;

export const repoFactsSchema = z.object({
  repoId: z.string().min(1),
  nodeVersion: z.string().nullable(),
  engines: z.string().nullable(),
  missingPaths: z.array(z.string()),
});
export type RepoFacts = z.infer<typeof repoFactsSchema>;

/** `measured: false` means `tokens` is unknown (MCP tool lists, for now). */
export const contextPartSchema = z.object({
  label: z.string().min(1),
  path: z.string().nullable(),
  tokens: z.number().int().nonnegative().nullable(),
  measured: z.boolean(),
});
export type ContextPart = z.infer<typeof contextPartSchema>;

export const contextCostSchema = z.object({
  agent: agentIdSchema,
  repoId: z.string().min(1),
  parts: z.array(contextPartSchema),
});
export type ContextCost = z.infer<typeof contextCostSchema>;

export const knowledgeRepoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  /** The repo's git remote origin, or null when it has none. Finds its Space. */
  origin: z.string().min(1).nullable().optional(),
  /** Harbor is on here (`harbor init` or `bind` on that Mac); absent from an older CLI. */
  connected: z.boolean().optional(),
});
export type KnowledgeRepo = z.infer<typeof knowledgeRepoSchema>;

/** One scanned file's full text, so a finding can offer a `file-edit`. */
export const knowledgeFileSchema = z.object({
  path: z.string().min(1),
  text: z.string(),
});
export type KnowledgeFile = z.infer<typeof knowledgeFileSchema>;

/**
 * One skill one agent lists, and how often it was used. `path` is the
 * SKILL.md. `plugin` is `name@marketplace` for a plugin skill. `tokens` is
 * its row in the skill list (name, description and `when_to_use`).
 * `uses30` counts Skill calls and typed `/name` in the last 30 days; it is
 * null, never 0, when that agent's chats were not read for all 30 days.
 * `override` is its `skillOverrides` value now, null when none is set.
 * A `built-in` skill ships with the agent: counted, never turned off.
 */
export const skillUseSchema = z.object({
  agent: agentIdSchema,
  name: z.string().min(1),
  source: z.enum(['user', 'project', 'plugin', 'built-in']),
  path: z.string().min(1),
  /**
   * The SKILL.md's real path when a link on the way makes it differ from
   * `path` (`npx skills` links `.claude/skills/<name>` to
   * `.agents/skills/<name>`). Other agents may read that file too.
   */
  realPath: z.string().min(1).optional(),
  plugin: z.string().min(1).nullable(),
  repoId: z.string().min(1).nullable(),
  tokens: z.number().int().nonnegative(),
  uses30: z.number().int().nonnegative().nullable(),
  override: skillOverrideSchema.nullable().optional(),
  /**
   * True when Claude Code lists only the name: the description did not fit in
   * the skill list budget, so Claude cannot match a message to it. Absent
   * otherwise, and for Codex and Cursor, which list every description.
   */
  descriptionCut: z.boolean().optional(),
});
export type SkillUse = z.infer<typeof skillUseSchema>;

/**
 * One source of Claude Code skills, priced the way context-tax prices it
 * (its ledger's `perCall`): a plugin (`plugin` set; `repoId` set when only
 * that project turns it on), your own skills (`user`), one project's
 * (`project`), or the ones Claude Code ships (`built-in`). `tokensPerTurn`
 * is what their rows add to every Claude Code turn as fitted; `turns30` the
 * turns in 30 days where that list is sent; `costPerUse` is
 * `tokensPerTurn x turns30 / uses30`, null with no measured use.
 */
export const skillSourceCostSchema = z.object({
  source: z.enum(['user', 'project', 'plugin', 'built-in']),
  plugin: z.string().min(1).nullable(),
  repoId: z.string().min(1).nullable(),
  skills: z.number().int().nonnegative(),
  uses30: z.number().int().nonnegative().nullable(),
  tokensPerTurn: z.number().int().nonnegative(),
  turns30: z.number().int().nonnegative(),
  costPerUse: z.number().int().nonnegative().nullable(),
  chats30: z.number().int().nonnegative().optional(),
  readTokens: z.number().int().nonnegative().optional(),
});
export type SkillSourceCost = z.infer<typeof skillSourceCostSchema>;

/**
 * `GET /skills`: a skill as the Skills screen shows it, with its one-line
 * description from the scan (null for a built-in skill, which has no file).
 */
export const skillViewSchema = skillUseSchema.extend({
  description: z.string().nullable(),
  /**
   * Why Harbor cannot edit, move or remove this skill, in words for the
   * person; null when it can. Only a Claude Code skill in a `.claude/skills`
   * folder (`<place>/.claude/skills/<name>/SKILL.md`) can be changed: Claude
   * Code replaces a plugin's skills when the plugin updates, and a built-in
   * skill has no file.
   */
  readOnly: z.string().nullable(),
  /**
   * Why Harbor will not move or remove this skill's folder, though it may
   * edit its SKILL.md; null when it can. A linked skill folder (`realPath`)
   * is shared: its SKILL.md edits go to the shared file, but moving or
   * removing a link is the job of the tool that made it.
   */
  folderLocked: z.string().nullable(),
  /**
   * A short hash of its SKILL.md text: copies of one skill in several places
   * with the same version are the same file. Absent when the text was not read.
   */
  version: z.string().optional(),
});
export type SkillView = z.infer<typeof skillViewSchema>;

/**
 * Where a skill lives: `null` is Everywhere (`~/.claude/skills`), a repo id
 * is that project's `.claude/skills`.
 */
const skillPlaceSchema = z.string().min(1).max(200).nullable();

/** A Claude Code skill's folder name: lowercase letters, digits and hyphens. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `GET /skills/file?path=`: a skill's whole SKILL.md, as the last scan read it. */
export const skillFileQuerySchema = z.object({
  path: z.string().min(1).max(4096),
});
export type SkillFileQuery = z.infer<typeof skillFileQuerySchema>;

export const skillFileResponseSchema = z.object({
  path: z.string().min(1),
  text: z.string(),
});
export type SkillFileResponse = z.infer<typeof skillFileResponseSchema>;

/** The biggest SKILL.md Harbor writes, in characters. */
export const SKILL_TEXT_MAX = 60_000;

/** `PATCH /skills/file`: a skill's SKILL.md, whole, with its new text. */
export const skillEditBodySchema = z.object({
  path: z.string().min(1).max(4096),
  text: z.string().min(1).max(SKILL_TEXT_MAX),
});
export type SkillEditBody = z.infer<typeof skillEditBodySchema>;

/** `POST /skills`: a new Claude Code skill, written as `<place>/.claude/skills/<name>/SKILL.md`. */
export const skillCreateBodySchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(SKILL_NAME, 'Use lowercase letters, digits and hyphens only.'),
  description: z.string().trim().min(1).max(1024),
  body: z.string().max(SKILL_TEXT_MAX),
  repoId: skillPlaceSchema,
});
export type SkillCreateBody = z.infer<typeof skillCreateBodySchema>;

/** `POST /skills/remove`: the whole skill folder of this SKILL.md. */
export const skillRemoveBodySchema = z.object({
  path: z.string().min(1).max(4096),
});
export type SkillRemoveBody = z.infer<typeof skillRemoveBodySchema>;

/** `POST /skills/move`: the skill folder goes to Everywhere (null) or a project. */
export const skillMoveBodySchema = z.object({
  path: z.string().min(1).max(4096),
  repoId: skillPlaceSchema,
});
export type SkillMoveBody = z.infer<typeof skillMoveBodySchema>;

/**
 * `POST /skills/setting`: turn one Claude Code skill (its SKILL.md `path`) on
 * or off. Answers like an item write: one `skill-setting` change for the
 * desktop app with an `editId`, reported to `POST /items/edits/:editId/applied`.
 */
export const skillSettingBodySchema = z.object({
  path: z.string().min(1).max(4096),
  on: z.boolean(),
});
export type SkillSettingBody = z.infer<typeof skillSettingBodySchema>;

/**
 * `POST /plugins/setting`: one Claude Code plugin's `enabledPlugins` entry, as
 * `harbor plugins on|off|default` planned it on this Mac. Answers like an item
 * write: one `plugin-setting` change with an `editId`; the CLI writes it
 * (checking the file and the plugin itself) and reports it to
 * `POST /items/edits/:editId/applied`, which puts it in History with its Undo.
 */
export const pluginSettingBodySchema = z.object({
  path: z
    .string()
    .min(1)
    .max(4096)
    .regex(
      /^\/.*\/\.claude\/settings(?:\.local)?\.json$/,
      'A plugin is set in a Claude Code settings.json or settings.local.json.'
    ),
  plugin: z
    .string()
    .regex(
      /^[A-Za-z0-9._-]{1,100}@[A-Za-z0-9._-]{1,100}$/,
      'A plugin is named as name@marketplace.'
    ),
  value: z.boolean().nullable(),
  before: z.boolean().nullable(),
});
export type PluginSettingBody = z.infer<typeof pluginSettingBodySchema>;

export const UNREAD_REASONS = ['not-text', 'too-big'] as const;

/**
 * A rules file the scanner did not read. "not-text": a NUL byte or not valid
 * UTF-8; no items, no `files` entry, `bytes` null. "too-big": over the 256 KB
 * read cap; `bytes` is its size on disk, no items and no `files` entry, but
 * its cost part is still sent (tokens = ceil(bytes / 4), measured).
 */
export const unreadFileSchema = z.object({
  path: z.string().min(1),
  reason: z.enum(UNREAD_REASONS),
  bytes: z.number().int().nonnegative().nullable(),
});
export type UnreadFile = z.infer<typeof unreadFileSchema>;

/** A rules file one agent reads, there or not: see `giveFiles`. */
export const giveFileSchema = z.object({
  agent: agentIdSchema,
  repoId: z.string().min(1).nullable(),
  path: z.string().min(1),
});
export type GiveFile = z.infer<typeof giveFileSchema>;

export const knowledgeSnapshotSchema = z.object({
  version: z.literal(1),
  takenAt: isoDate,
  /** Agents found on this Mac. One entry means one-agent mode. */
  agents: z.array(agentIdSchema),
  repos: z.array(knowledgeRepoSchema),
  items: z.array(knowledgeItemSchema),
  /** Runs of a command a rule forbids. */
  broken: z.array(commandEvidenceSchema),
  /** Found against `repoFacts` in the CLI. */
  stale: z.array(
    z.object({ itemId: z.string().min(1), reason: z.string().min(1) })
  ),
  repoFacts: z.array(repoFactsSchema),
  context: z.array(contextCostSchema),
  sessions: z.object({
    count: z.number().int().nonnegative(),
    days: z.number().int().positive(),
    byAgent: z.partialRecord(agentIdSchema, z.number().int().nonnegative()),
    ...sessionsByRepoShape,
  }),
  /**
   * The full text of every rules and memory file scanned (no skills). Without
   * it no finding can offer to rewrite a file.
   */
  files: z.array(knowledgeFileSchema).optional(),
  /** Every skill each agent lists, with its use. Optional so older snapshots still parse. */
  skills: z.array(skillUseSchema).optional(),
  /**
   * The whole SKILL.md of each skill with a file (not built-in ones), at most
   * 64 KB each, so the Skills screen can show it and an edit is built on what
   * the scan read. Kept apart from `files`: no check reads a skill as rules.
   */
  skillFiles: z.array(knowledgeFileSchema).optional(),
  /**
   * Tokens Claude Code gives its skill list: 1% of the context window its
   * model setting asks for. Absent when unknown; then no card claims pages.
   */
  skillListBudget: z.number().int().positive().optional(),
  /**
   * Bytes of AGENTS.md text Codex reads in one project, from the repo root
   * down: its `project_doc_max_bytes` setting (32768 by default). Absent
   * without Codex; then no card says what Codex cuts.
   */
  codexDocMaxBytes: z.number().int().nonnegative().optional(),
  /**
   * The rules file each agent found on this Mac reads in each project
   * (`repoId`) and in every project (null), there yet or not: where "Give"
   * writes a rule when that agent reads no file of the project. An agent
   * with no file for every project (Cursor, Copilot) has no null entry.
   * Absent from an older CLI.
   */
  giveFiles: z.array(giveFileSchema).optional(),
  /** Rules files the scanner could not read, one entry per path. */
  skipped: z.array(unreadFileSchema).optional(),
  /** Claude Code's skills by where they come from, priced per use. Absent without Claude Code. */
  skillSources: z.array(skillSourceCostSchema).optional(),
});
export type KnowledgeSnapshot = z.infer<typeof knowledgeSnapshotSchema>;

// ===== Changes and findings =====

export const changeSchema = z.discriminatedUnion('type', [
  /** `before` and `after` are the full text of the file. */
  z.object({
    type: z.literal('file-edit'),
    path: z.string().min(1),
    before: z.string(),
    after: z.string(),
  }),
  /**
   * Memory notes, and a CLAUDE.md Harbor made itself (the undo of its
   * `file-create`).
   */
  z.object({ type: z.literal('file-delete'), path: z.string().min(1) }),
  /**
   * A new rules file, written with `text`: one an agent reads that is not
   * there yet (`giveFiles`, a Give), or a CLAUDE.md in a folder whose
   * AGENTS.md the last scan read. Nothing may be at `path` yet. The desktop
   * app writes it; its undo takes the file away while it still holds `text`.
   */
  z.object({
    type: z.literal('file-create'),
    path: z.string().min(1),
    text: z.string().min(1),
  }),
  z.object({
    type: z.literal('harbor-rule'),
    text: z.string().min(1),
    repoId: z.string().min(1).nullable(),
  }),
  z.object({
    type: z.literal('guardrail'),
    pattern: z.string().min(1),
    message: z.string().min(1),
    repoId: z.string().min(1).nullable(),
    mode: z.enum(['block', 'ask']),
  }),
  /**
   * Sets `skillOverrides[skill]` in a Claude Code settings file, keeping the
   * rest of the file. `value` null removes the entry; `before` is the value
   * it replaces, null when there was none. The desktop app writes it.
   */
  z.object({
    type: z.literal('skill-setting'),
    path: z.string().min(1),
    skill: z.string().min(1),
    value: skillOverrideSchema.nullable(),
    before: skillOverrideSchema.nullable(),
  }),
  /**
   * Sets `enabledPlugins[plugin]` ("name@marketplace") in a Claude Code
   * settings file, keeping the rest of the file: the user's settings.json
   * for a plugin on everywhere, a project's settings.local.json for one on
   * there. `value` null removes the entry; `before` is the value it
   * replaces, null when there was none. The desktop app writes it.
   */
  z.object({
    type: z.literal('plugin-setting'),
    path: z.string().min(1),
    plugin: z.string().min(1),
    value: z.boolean().nullable(),
    before: z.boolean().nullable(),
  }),
  /**
   * A new skill folder: `path` is its SKILL.md, written with `text`. Nothing
   * may be at the folder yet. The desktop app writes it.
   */
  z.object({
    type: z.literal('skill-create'),
    path: z.string().min(1),
    text: z.string().min(1),
  }),
  /**
   * The whole folder of the skill whose SKILL.md is `path` is taken away.
   * The desktop app keeps it, so Undo puts every file back.
   */
  z.object({ type: z.literal('skill-remove'), path: z.string().min(1) }),
  /**
   * The folder of the skill whose SKILL.md is `path` moves whole, so that
   * its SKILL.md is at `to`. Nothing may be at the new folder yet.
   */
  z.object({
    type: z.literal('skill-move'),
    path: z.string().min(1),
    to: z.string().min(1),
  }),
  z.object({ type: z.literal('none') }),
]);
export type Change = z.infer<typeof changeSchema>;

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
export const findingKindSchema = z.enum(FINDING_KINDS);
export type FindingKind = z.infer<typeof findingKindSchema>;

export const findingOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  detail: z.string(),
  suggested: z.boolean(),
  changes: z.array(changeSchema),
  /**
   * A file the app opens for the person to fix by hand, in place of a
   * change: choosing it decides nothing, and the finding stays open.
   */
  open: z.string().min(1).optional(),
});
export type FindingOption = z.infer<typeof findingOptionSchema>;

export const findingEvidenceSchema = z.object({
  text: z.string().min(1),
  path: z.string().nullable(),
  line: z.number().int().positive().nullable(),
  loadedBy: z.array(agentIdSchema).optional(),
  note: z.string().optional(),
  bad: z.boolean().optional(),
});
export type FindingEvidence = z.infer<typeof findingEvidenceSchema>;

export const FINDING_STATUSES = ['open', 'done', 'skipped'] as const;
export const findingStatusSchema = z.enum(FINDING_STATUSES);
export type FindingStatus = z.infer<typeof findingStatusSchema>;

export const findingSchema = z.object({
  id: z.string().min(1),
  kind: findingKindSchema,
  repoId: z.string().min(1).nullable(),
  short: z.string().min(1),
  question: z.string().min(1),
  why: z.string().min(1),
  evidence: z.array(findingEvidenceSchema),
  proof: z.string().nullable(),
  thinker: z
    .object({
      by: z.enum(['local', 'claude', 'codex', 'api-key']),
      calls: z.number().int().nonnegative(),
    })
    .nullable(),
  options: z.array(findingOptionSchema).min(1),
  status: findingStatusSchema,
});
export type Finding = z.infer<typeof findingSchema>;

// ===== Route bodies and answers =====

/** `POST /snapshot` answers how many findings the checks produced. */
export const snapshotResponseSchema = z.object({
  findings: z.number().int().nonnegative(),
});
export type SnapshotResponse = z.infer<typeof snapshotResponseSchema>;

/**
 * `GET /items`: an item with its topic and counts. `usedCount` is null when it
 * is not measured for this item; never a guess.
 */
export const knowledgeItemViewSchema = knowledgeItemSchema.extend({
  topic: z.string().min(1),
  usedCount: z.number().int().nonnegative().nullable(),
  brokenCount: z.number().int().nonnegative(),
  /**
   * A note's words under its title, as one line: what its copy in Harbor
   * says when it is given to every agent. Only on a note whose words differ
   * from its title.
   */
  said: z.string().min(1).optional(),
});
export type KnowledgeItemView = z.infer<typeof knowledgeItemViewSchema>;

/**
 * `itemIds` narrows the option to those rules (ids of items in the finding's
 * evidence): only their `harbor-rule` changes are applied. An option with any
 * other change cannot be narrowed. The `pick` option ("Let me pick") needs it.
 */
export const decisionBodySchema = z.object({
  optionId: z.string().min(1),
  itemIds: z.array(z.string().min(1).max(200)).min(1).max(5000).optional(),
});
export type DecisionBody = z.infer<typeof decisionBodySchema>;

/**
 * `POST /findings/:id/skip`: Skip takes an open card off the To fix list
 * (`skipped: true`) and Undo puts it back (`false`). It changes no file and no
 * rule, so it is not in History; a rescan keeps the status.
 */
export const skipBodySchema = z.object({
  skipped: z.boolean(),
});
export type SkipBody = z.infer<typeof skipBodySchema>;

/**
 * `PATCH /items/:id`: the rule's new text. `alsoIds` are the same rule's other
 * copies (in other files, or Harbor's): they get the same words in the same
 * change, so one Save is one write, one entry in History and one Undo.
 */
export const itemEditBodySchema = z.object({
  text: z.string().trim().min(1).max(4000),
  alsoIds: z.array(z.string().min(1).max(200)).max(200).optional(),
});
export type ItemEditBody = z.infer<typeof itemEditBodySchema>;

/**
 * A Harbor rule is edited by the server and recorded in History
 * (`historyId` set, `editId` null). A rule in a file comes back as one
 * `file-edit` for the desktop app to write, with an `editId` (`historyId`
 * null): the app reports the write to `POST /items/edits/:editId/applied`,
 * which records it. An edit not reported within an hour expires.
 */
export const itemEditResponseSchema = z.object({
  changes: z.array(changeSchema),
  historyId: z.string().min(1).nullable(),
  editId: z.string().min(1).nullable(),
});
export type ItemEditResponse = z.infer<typeof itemEditResponseSchema>;

/**
 * Where a rule goes. `harbor`: Harbor gives it to every agent, in one
 * project (`repoId`) or in all of them (null). `file`: a rules file the last
 * scan read, under its `## section` heading (added at the end when the
 * heading is missing), or at the end of the file.
 */
export const itemTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('harbor'),
    repoId: z.string().min(1).nullable(),
  }),
  z.object({
    kind: z.literal('file'),
    path: z.string().min(1).max(4096),
    section: z.string().trim().min(1).max(200).optional(),
  }),
]);
export type ItemTarget = z.infer<typeof itemTargetSchema>;

/** `POST /items`: a new rule. */
export const itemCreateBodySchema = z.object({
  text: z.string().trim().min(1).max(4000),
  target: itemTargetSchema,
});
export type ItemCreateBody = z.infer<typeof itemCreateBodySchema>;

/** `POST /items/:id/move`: the rule leaves where it is and goes to `to`. */
export const itemMoveBodySchema = z.object({ to: itemTargetSchema });
export type ItemMoveBody = z.infer<typeof itemMoveBodySchema>;

/** Most rules one bulk request may change. */
export const ITEM_BULK_MAX = 500;

/** `POST /items/bulk`: remove or move many rules as one change. `to` is required to move. */
export const itemBulkBodySchema = z
  .object({
    ids: z.array(z.string().min(1).max(200)).min(1).max(ITEM_BULK_MAX),
    action: z.enum(['delete', 'move']),
    to: itemTargetSchema.optional(),
  })
  .refine((body) => body.action !== 'move' || body.to !== undefined, {
    message: 'Say where to move the rules: add "to".',
    path: ['to'],
  });
export type ItemBulkBody = z.infer<typeof itemBulkBodySchema>;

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
export const itemWriteResponseSchema = itemEditResponseSchema;
export type ItemWriteResponse = ItemEditResponse;

/**
 * Where `POST /items/relocate` sends rules: a place (`harbor`, `file`),
 * Harbor in each rule's own project (`own-project`, "Move to Learnings":
 * the file line goes), every agent (`every-agent`, "Give to every agent":
 * the rule stays where it is written and goes into a rules file each other
 * agent reads), or one agent (`agent`, "Give to Codex": a rules file of the
 * project that agent reads, made when there is none, as `giveFiles` says).
 */
export const relocateToSchema = z.discriminatedUnion('kind', [
  ...itemTargetSchema.options,
  z.object({ kind: z.literal('own-project') }),
  z.object({ kind: z.literal('every-agent') }),
  z.object({ kind: z.literal('agent'), agent: agentIdSchema }),
]);
export type RelocateTo = z.infer<typeof relocateToSchema>;

/**
 * `POST /items/relocate`: give or move rules (ids of any of their places) as
 * one change and one History entry. A rule written in two files lands once.
 * `widen: true` confirms that a folder's rule may reach its whole project.
 */
export const itemRelocateBodySchema = z.object({
  ids: z.array(z.string().min(1).max(200)).min(1).max(ITEM_BULK_MAX),
  to: relocateToSchema,
  widen: z.boolean().optional(),
});
export type ItemRelocateBody = z.infer<typeof itemRelocateBodySchema>;

/** A folder's rule would reach its whole project: asked before anything is written. */
export const widenQuestionSchema = z.object({
  folders: z.array(z.string().min(1)).min(1),
  message: z.string().min(1),
});
export type WidenQuestion = z.infer<typeof widenQuestionSchema>;

/**
 * What `POST /items/relocate` answers: an `ItemWriteResponse`, with where
 * the rules went (`placed`) and the History line (`summary`). With `widen`
 * set, nothing was written (no changes, both ids null): ask the person, then
 * send the same body with `widen: true`.
 */
export const itemRelocateResponseSchema = itemEditResponseSchema.extend({
  placed: z.array(itemTargetSchema),
  summary: z.string().min(1),
  widen: widenQuestionSchema.nullable(),
});
export type ItemRelocateResponse = z.infer<typeof itemRelocateResponseSchema>;

/**
 * `POST /items/edits/:editId/applied` takes `AppliedBody`. On `ok` the edit
 * is in History (its undo is the reverse file-edit); when the app could not
 * write, nothing is recorded and `historyId` is null.
 */
export const editAppliedResponseSchema = z.object({
  historyId: z.string().min(1).nullable(),
});
export type EditAppliedResponse = z.infer<typeof editAppliedResponseSchema>;

/**
 * `GET /items/edits/waiting`: the writes Harbor is still waiting to hear
 * about, each with the file changes it asked for. The Harbor app reads it when
 * it starts: a write the last run made but never reported is reported now.
 */
export const waitingEditsResponseSchema = z.object({
  edits: z.array(
    z.object({
      editId: z.string().min(1),
      createdAt: z.string().min(1),
      changes: z.array(changeSchema),
    })
  ),
});
export type WaitingEditsResponse = z.infer<typeof waitingEditsResponseSchema>;

/** File changes only. Harbor-side changes were applied by the server. */
export const decisionResponseSchema = z.object({
  changes: z.array(changeSchema),
});
export type DecisionResponse = z.infer<typeof decisionResponseSchema>;

export const appliedBodySchema = z.object({
  ok: z.boolean(),
  error: z.string().min(1).optional(),
});
export type AppliedBody = z.infer<typeof appliedBodySchema>;

/** `historyId` is null when the apply failed and nothing was recorded. */
export const appliedResponseSchema = z.object({
  status: findingStatusSchema,
  historyId: z.string().min(1).nullable(),
});
export type AppliedResponse = z.infer<typeof appliedResponseSchema>;

/** One row of `GET /cost`: a context part, how much of it was used, and the finding about it. */
export const costPartViewSchema = contextPartSchema.extend({
  /** Share of the part's rules used in the last 30 days, 0 to 100. Null when not measured. */
  usedPercent: z.number().min(0).max(100).nullable(),
  findingId: z.string().min(1).nullable(),
});
export type CostPartView = z.infer<typeof costPartViewSchema>;

export const costResponseSchema = contextCostSchema.extend({
  parts: z.array(costPartViewSchema),
  /** What Harbor itself added to recent prompts. Null numbers mean not measured. */
  harbor: z.object({
    averageTokens: z.number().int().nonnegative().nullable(),
    prompts: z.number().int().nonnegative(),
    promptsWithNone: z.number().int().nonnegative(),
  }),
  /**
   * The hero's before and after, in tokens. `before` is every measured part.
   * `after` is what would still be read before every message once every open
   * cut is made: a file with a cut counts as what the cut leaves, and a part
   * Harbor cannot cut (skills, tools, memory, a short file) counts in full.
   * The rules Harbor hands over per message are not in it; see `harbor`.
   */
  cut: z.object({
    before: z.number().int().nonnegative(),
    after: z.number().int().nonnegative(),
  }),
});
export type CostResponse = z.infer<typeof costResponseSchema>;

/** A Map corner: an agent with several agents, a source with one. */
export const mapCornerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('agent'),
    id: agentIdSchema,
    label: z.string().min(1),
  }),
  z.object({
    type: z.literal('source'),
    id: sourceKindSchema,
    label: z.string().min(1),
  }),
]);
export type MapCorner = z.infer<typeof mapCornerSchema>;

export const mapResponseSchema = z.object({
  repoId: z.string().min(1).nullable(),
  corners: z.array(mapCornerSchema),
  topics: z.array(
    z.object({ name: z.string().min(1), count: z.number().int().nonnegative() })
  ),
  /** How many of a topic's items reach a corner. */
  coverage: z.array(
    z.object({
      corner: z.string().min(1),
      topic: z.string().min(1),
      count: z.number().int().nonnegative(),
    })
  ),
  disagreements: z.array(
    z.object({
      topic: z.string().min(1),
      corners: z.tuple([z.string().min(1), z.string().min(1)]),
      findingId: z.string().min(1),
    })
  ),
});
export type MapResponse = z.infer<typeof mapResponseSchema>;

/** One change Harbor made, with what undoes it. */
export const historyEntrySchema = z.object({
  id: z.string().min(1),
  at: isoDate,
  findingId: z.string().min(1).nullable(),
  summary: z.string().min(1),
  changes: z.array(changeSchema),
  /** File changes that reverse `changes`, in order. Harbor-side changes are undone by the server. */
  undo: z.array(changeSchema),
  undoneAt: isoDate.nullable(),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

/**
 * `POST /history/:id/undo`: the Harbor side is undone by the server; the
 * entry's file changes (`undo`) come back for the desktop app to write.
 */
export const undoResponseSchema = z.object({
  changes: z.array(changeSchema),
  undoneAt: isoDate,
});
export type UndoResponse = z.infer<typeof undoResponseSchema>;

/**
 * `GET /summary`: what First open and one-agent mode need, from the stored
 * snapshot and findings. Before the first scan: `takenAt` null, empty lists,
 * zero counts.
 */
export const knowledgeSummarySchema = z.object({
  takenAt: isoDate.nullable(),
  agents: z.array(agentIdSchema),
  repos: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      connected: z.boolean().optional(),
    })
  ),
  sessions: z.object({
    count: z.number().int().nonnegative(),
    days: z.number().int().nonnegative(),
    byAgent: z.partialRecord(agentIdSchema, z.number().int().nonnegative()),
    ...sessionsByRepoShape,
  }),
  /** Rules found. */
  items: z.number().int().nonnegative(),
  findingsOpen: z.number().int().nonnegative(),
  /**
   * Measured tokens each agent reads on every prompt: the sum of its measured
   * context parts, averaged over the repos measured for it. An agent with
   * nothing measured is left out.
   */
  tokensPerPrompt: z.partialRecord(
    agentIdSchema,
    z.number().int().nonnegative()
  ),
  /**
   * The same, once every open cut is made: a cut file counts as what it
   * leaves, every part Harbor cannot cut counts in full.
   */
  tokensAfterCut: z.partialRecord(
    agentIdSchema,
    z.number().int().nonnegative()
  ),
  /** Where Give writes for each agent (the snapshot's `giveFiles`), so the app can name the file. */
  giveFiles: z.array(giveFileSchema).optional(),
});
export type KnowledgeSummary = z.infer<typeof knowledgeSummarySchema>;

// ===== Fixture files =====

/**
 * `__fixtures__/views.<mode>.json`: what the read routes answer for one mode,
 * so the screens can be built against the stubs.
 */
export const knowledgeViewsSchema = z.object({
  items: z.array(knowledgeItemViewSchema),
  cost: z.array(costResponseSchema),
  map: mapResponseSchema,
  history: z.array(historyEntrySchema),
});
export type KnowledgeViews = z.infer<typeof knowledgeViewsSchema>;

export const findingListSchema = z.array(findingSchema);
