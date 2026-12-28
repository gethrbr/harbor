/**
 * The knowledge manager's server side: store a snapshot and run the checks,
 * answer the read routes, apply a decision's Harbor-side changes, and keep
 * the history with what undoes each change.
 *
 * A decision applies `harbor-rule` and `guardrail` changes at once and hands
 * the file changes back for the desktop app to write. `/applied` then closes
 * the finding and writes History; if the desktop app could not write, the
 * Harbor-side changes are taken back, so the two sides never half-apply.
 * A decision with no file changes is closed at once.
 */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';

import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';

import { asksSomething, buildFindings } from './build';
import type { UsageCount } from './checks';
import type {
  AgentId,
  AppliedBody,
  AppliedResponse,
  Change,
  CostResponse,
  DecisionResponse,
  Finding,
  FindingStatus,
  HistoryEntry,
  EditAppliedResponse,
  WaitingEditsResponse,
  ItemBulkBody,
  ItemCreateBody,
  ItemEditResponse,
  ItemRelocateBody,
  ItemRelocateResponse,
  ItemTarget,
  ItemWriteResponse,
  KnowledgeItem,
  KnowledgeItemView,
  KnowledgeRepo,
  KnowledgeSnapshot,
  KnowledgeSummary,
  MapResponse,
  SkillCreateBody,
  SkillEditBody,
  SkillFileResponse,
  SkillMoveBody,
  SkillRemoveBody,
  PluginSettingBody,
  SkillSettingBody,
  SkillUse,
  SkillView,
  SnapshotResponse,
  UndoResponse,
} from './contract';
import { FINDING_KINDS } from './contract';
import {
  type Actor,
  atomIdOfPath,
  conventionIdOfPath,
  type HarborPort,
} from './harbor-port';
import { harborItemId, stillTrue, withLiveRules } from './harbor-rules';
import { isLineEditable, SOURCE_LABEL } from './labels';
import { type RanAgainstRule, ranAgainstRules } from './ran-against-rules';
import { planRelocate, type RelocatePlan } from './relocate';
import { shareGive } from './share-give';
import {
  afterSkillWrite,
  homeOf,
  setSkillOverrides,
  settingsFileOf,
  skillEditPath,
  skillFolderLocked,
  skillFolderOf,
  skillLocked,
  skillPathIn,
  skillReadOnly,
  skillText,
  skillTexts,
  skillViews,
} from './skills';
import {
  type HarborUndo,
  type PendingEdit,
  isFileChange,
  type KnowledgeState,
  readHistory,
  readSnapshot,
  ownValue,
  readState,
  type Retext,
  serialized,
  setOwn,
  type StoredHistoryEntry,
  toHistoryEntry,
  writeHistory,
  writeSnapshot,
  writeState,
} from './store';
import {
  editLines,
  fileName,
  normalizeRule,
  quote,
  snapshotFiles,
} from './text';
import { costView, itemViews, mapView, summaryView } from './views';
import {
  afterWrite,
  isAt,
  type ItemOp,
  placeName,
  planWrites,
  type IdMove,
  retextItem,
  targetName,
  type WritePlan,
} from './writes';

const DAY = 86_400_000;

/**
 * The ids of the rules a change waiting for the Harbor app touches: each
 * pending edit's rules, and the rules each pending decision's card quotes.
 */
function waitingItemIds(
  state: KnowledgeState,
  live: KnowledgeSnapshot
): Set<string> {
  const ids = new Set<string>();
  // A write holds its rules for `LOCK_MS` only. One left waiting longer (the
  // app closed mid-save, a terminal prompt left open) no longer blocks the
  // person: every write checks the file still holds what it expects before it
  // writes, so a second change can never overwrite the first unseen.
  const lockedSince = Date.now() - LOCK_MS;
  const locking = Object.values(unexpired(state.pendingEdits)).filter(
    (edit) => Date.parse(edit.createdAt) >= lockedSince
  );
  for (const edit of locking) {
    for (const id of edit.itemIds ?? []) ids.add(id);
    for (const textEdit of textEditsOf(edit)) ids.add(textEdit.itemId);
  }
  const findings = new Map(state.findings.map((f) => [f.id, f]));
  for (const findingId of Object.keys(state.pending)) {
    for (const e of findings.get(findingId)?.evidence ?? []) {
      const quoted = normalizeRule(e.text);
      for (const item of live.items) {
        if (item.source.path === e.path && normalizeRule(item.text) === quoted)
          ids.add(item.id);
      }
    }
  }
  return ids;
}

/** Refuses a change to a rule another change is still waiting on. */
function refuseWaiting(
  state: KnowledgeState,
  live: KnowledgeSnapshot,
  itemIds: readonly string[]
): void {
  const waiting = waitingItemIds(state, live);
  if (itemIds.some((id) => waiting.has(id))) {
    throw new AppError(
      'A change to this rule is waiting for the Harbor app. Let it finish, then try again.',
      409
    );
  }
}

/**
 * Moves what the state keeps by item id (its use counts, its topic and any
 * decision that names it) from each rule's old id to its new one. All at
 * once, so two copies that swap ids swap what they keep.
 */
function moveItemIds(state: KnowledgeState, moves: readonly IdMove[]): void {
  const real = moves.filter((m) => m.from !== m.to);
  if (real.length === 0) return;
  const move = <T>(record: Record<string, T>): void => {
    const values = real.map((m) => ownValue(record, m.from));
    for (const m of real) delete record[m.from];
    real.forEach((m, n) => {
      const value = values[n];
      if (value !== undefined) setOwn(record, m.to, value);
    });
  };
  move(state.usage);
  move(state.topics);
  const to = new Map(real.map((m) => [m.from, m.to]));
  for (const decision of Object.values(state.pending)) {
    decision.itemIds = decision.itemIds?.map((id) => to.get(id) ?? id);
  }
}
/** The rule text edits a pending write carries: the one of old, or several saved together. */
function textEditsOf(
  edit: PendingEdit
): readonly { itemId: string; to: string }[] {
  return [...(edit.textEdit ? [edit.textEdit] : []), ...(edit.textEdits ?? [])];
}

/** How long a waiting write holds its rules against another change. */
export const LOCK_MS = 2 * 60 * 1000;

/** A write the app has not reported within this long has its Harbor side taken back. */
export const EDIT_TTL_MS = 60 * 60 * 1000;

/** How long a write taken back at the hour is kept, so a late ok can still land. */
export const EXPIRED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether the record is a write the app may still report: it carries its changes. */
function isWrite(edit: PendingEdit): boolean {
  // An edit stored before writes carried their changes has no `changes`.
  return Array.isArray(edit.changes);
}

/** The writes still waiting: younger than `EDIT_TTL_MS` and not taken back. */
function unexpired(
  edits: Record<string, PendingEdit> | undefined
): Record<string, PendingEdit> {
  const cutoff = Date.now() - EDIT_TTL_MS;
  return Object.fromEntries(
    Object.entries(edits ?? {}).filter(
      ([, edit]) =>
        isWrite(edit) && !edit.expired && Date.parse(edit.createdAt) >= cutoff
    )
  );
}

/** What `made` holds that is not in `left`: the part of it that was undone. */
function undoneOf(made: HarborUndo, left: HarborUndo): HarborUndo {
  const not =
    (ids: readonly string[] = []) =>
    (id: string) =>
      !ids.includes(id);
  return {
    conventionIds: made.conventionIds.filter(not(left.conventionIds)),
    guardrailIds: made.guardrailIds.filter(not(left.guardrailIds)),
    edits: (made.edits ?? []).filter(
      (e) => !(left.edits ?? []).some((l) => l.conventionId === e.conventionId)
    ),
    retired: (made.retired ?? []).filter(not(left.retired)),
  };
}
/** Harbor's own prompt numbers cover this many days, like `usedCount`. */
const RECENT_DAYS = 30;

function notScanned(): AppError {
  return new AppError(
    'Harbor has not scanned this Mac yet. Open the Harbor app, or run harbor knowledge --send, then try again.',
    404
  );
}

function findingOr404(state: KnowledgeState, id: string): Finding {
  const finding = state.findings.find((f) => f.id === id);
  if (!finding) {
    throw new AppError(
      'Harbor no longer has that decision. It may have gone with the last scan; reload the list.',
      404
    );
  }
  return finding;
}

/** The changes that put each file back, newest first. */
function undoOf(
  changes: readonly Change[],
  files: Map<string, string>,
  skillFiles: Map<string, string> = new Map()
): Change[] {
  const undo: Change[] = [];
  for (const change of [...changes].reverse()) {
    if (change.type === 'file-edit') {
      undo.push({
        type: 'file-edit',
        path: change.path,
        before: change.after,
        after: change.before,
      });
    } else if (change.type === 'file-delete') {
      // An empty `before` recreates the file. Without its text it cannot come back.
      const text = files.get(change.path);
      if (text !== undefined) {
        undo.push({
          type: 'file-edit',
          path: change.path,
          before: '',
          after: text,
        });
      }
    } else if (change.type === 'file-create') {
      // The app takes away the file it made, from its own record, only while it still holds `text`.
      undo.push({ type: 'file-delete', path: change.path });
    } else if (change.type === 'skill-setting') {
      undo.push({ ...change, value: change.before, before: change.value });
    } else if (change.type === 'plugin-setting') {
      undo.push({ ...change, value: change.before, before: change.value });
    } else if (change.type === 'skill-create') {
      undo.push({ type: 'skill-remove', path: change.path });
    } else if (change.type === 'skill-move') {
      undo.push({ type: 'skill-move', path: change.to, to: change.path });
    } else if (change.type === 'skill-remove') {
      // The app keeps the whole folder and puts it back from its own copy.
      // This is the way back without it: the SKILL.md as the scan read it.
      const text = skillFiles.get(change.path);
      if (text !== undefined) {
        undo.push({ type: 'skill-create', path: change.path, text });
      }
    }
  }
  return undo;
}

/**
 * The option's changes for the chosen rules only. Each rule must be in the
 * finding's evidence, and only `harbor-rule` changes can be narrowed.
 */
function narrowed(
  finding: Finding,
  changes: readonly Change[],
  itemIds: readonly string[],
  snapshot: KnowledgeSnapshot | null
): Change[] {
  const skills = changes.filter(
    (c): c is SkillSetting => c.type === 'skill-setting'
  );
  if (skills.length > 0 && skills.length === changes.length) {
    return narrowedSkills(finding, skills, itemIds);
  }
  const writesFiles = changes.some(
    (c) => c.type !== 'harbor-rule' && c.type !== 'none'
  );
  // A share card's files are worked out again for the rules picked.
  if (writesFiles && (finding.kind !== 'share' || !snapshot)) {
    throw new AppError(
      'This choice changes files or blocks a command, so it cannot be cut down to some rules. Choose it without picking rules.',
      400
    );
  }
  const byId = new Map(snapshot?.items.map((i) => [i.id, i]) ?? []);
  const chosen: KnowledgeItem[] = [];
  for (const id of new Set(itemIds)) {
    const item = byId.get(id);
    const inEvidence =
      item !== undefined &&
      finding.evidence.some(
        (e) =>
          e.path === item.source.path &&
          e.line === item.source.line &&
          e.text === item.text
      );
    if (!item || !inEvidence) {
      throw new AppError(
        'One of the rules picked is not in this card any more. Reload the list and pick again.',
        400
      );
    }
    chosen.push(item);
  }
  if (writesFiles && snapshot) {
    const given = shareGive(snapshot, snapshotFiles(snapshot), chosen);
    if (!given) {
      throw new AppError(
        'A file these rules go into changed since the last scan. Scan again, then pick again.',
        409
      );
    }
    return given.changes;
  }
  // Two copies of the same words are one change, so picking both makes one rule.
  return changes.filter(
    (c) =>
      c.type === 'harbor-rule' &&
      chosen.some(
        (i) =>
          normalizeRule(i.text) === normalizeRule(c.text) &&
          i.repoId === c.repoId
      )
  );
}

/**
 * How many rules were picked: copies with the same words in one project
 * are one rule, as one line in a file or one Harbor rule.
 */
function pickedRules(
  finding: Finding,
  itemIds: readonly string[],
  snapshot: KnowledgeSnapshot | null
): number {
  const byId = new Map(snapshot?.items.map((i) => [i.id, i]) ?? []);
  const keys = new Set(
    itemIds.map((id) => {
      const item = byId.get(id);
      return item ? `${item.repoId ?? ''}\n${normalizeRule(item.text)}` : id;
    })
  );
  return Math.min(keys.size, finding.evidence.length);
}

type SkillSetting = Extract<Change, { type: 'skill-setting' }>;

/**
 * The unused-skills card narrowed to the skills picked. There `itemIds` are
 * the skills' SKILL.md paths, as its evidence lists them. The evidence and
 * each option's changes come from one list in one order, so the change at a
 * skill's place is that skill's.
 */
function narrowedSkills(
  finding: Finding,
  changes: readonly SkillSetting[],
  paths: readonly string[]
): Change[] {
  const aligned =
    finding.evidence.length === changes.length &&
    finding.evidence.every((e, i) => e.text === changes[i]?.skill);
  if (!aligned) {
    throw new AppError(
      'This choice cannot be cut down to some skills. Choose it without picking skills.',
      400
    );
  }
  const picked = new Set(paths);
  for (const path of picked) {
    if (!finding.evidence.some((e) => e.path === path)) {
      throw new AppError(
        'One of the skills picked is not in this card any more. Reload the list and pick again.',
        400
      );
    }
  }
  return changes.filter((_, i) => picked.has(finding.evidence[i]?.path ?? ''));
}

/**
 * The Claude Code skill at `path` that Harbor may change; else a 404 or a 400
 * that says why. `folder` asks for its folder too (move, remove), which a
 * linked skill does not allow.
 */
function changeableSkill(
  snapshot: KnowledgeSnapshot,
  path: string,
  what: 'file' | 'folder'
): SkillUse {
  const skill = (snapshot.skills ?? []).find(
    (s) => s.agent === 'claude' && s.path === path
  );
  if (!skill) {
    throw new AppError(
      "That skill is not in Harbor's last look at this Mac. Scan again, then try once more.",
      404
    );
  }
  const locked =
    what === 'file' ? skillReadOnly(skill) : skillFolderLocked(skill);
  if (locked !== null) throw new AppError(locked, 400);
  return skill;
}

/** Where a skill goes: its folder's base, and how a sentence names it. */
interface SkillPlace {
  base: string;
  /** "Everywhere" or the project's name. */
  label: string;
  /** "everywhere" or "in shop-web". */
  inWords: string;
}

function placeOf(
  snapshot: KnowledgeSnapshot,
  repoId: string | null
): SkillPlace {
  if (repoId === null) {
    // The server runs on this Mac, so its home is the person's when the scan saw none.
    return {
      base: homeOf(snapshot) ?? homedir(),
      label: 'Everywhere',
      inWords: 'everywhere',
    };
  }
  const repo = snapshot.repos.find((r) => r.id === repoId);
  if (!repo) {
    throw new AppError(
      `The last scan has no project "${repoId}". Scan again, then choose again.`,
      409
    );
  }
  return { base: repo.path, label: repo.name, inWords: `in ${repo.name}` };
}

/** Refuses a skill folder that is already there, or a Claude Code skill of that name in that place. */
function refuseTaken(
  snapshot: KnowledgeSnapshot,
  path: string,
  name: string,
  inWords: string
): void {
  const base = skillFolderOf(path)?.base;
  const taken = (snapshot.skills ?? []).some(
    (s) =>
      s.agent === 'claude' &&
      s.source !== 'plugin' &&
      s.source !== 'built-in' &&
      (s.path === path ||
        (s.name === name && skillFolderOf(s.path)?.base === base))
  );
  if (taken) {
    throw new AppError(
      `There is already a skill called "${name}" ${inWords}. Pick another name, or change that one.`,
      409
    );
  }
}

/** The SKILL.md paths a change touches, so two changes to one skill never wait at once. */
function skillPathsOf(change: Change): string[] {
  switch (change.type) {
    case 'file-edit':
    case 'skill-create':
    case 'skill-remove':
      return [change.path];
    case 'skill-move':
      return [change.path, change.to];
    default:
      return [];
  }
}

/** The rule with that id in the snapshot, or a 404 that says what to do. */
function itemOr404(snapshot: KnowledgeSnapshot, id: string): KnowledgeItem {
  const item = snapshot.items.find((i) => i.id === id);
  if (!item) {
    throw new AppError(
      'That rule is not there any more. It may have gone with the last scan or a change since; reload the list.',
      404
    );
  }
  return item;
}

const NO_UNDO = (): HarborUndo => ({
  conventionIds: [],
  guardrailIds: [],
  edits: [],
});

function undoCount(undo: HarborUndo): number {
  return (
    undo.conventionIds.length +
    undo.guardrailIds.length +
    (undo.edits?.length ?? 0) +
    (undo.retired?.length ?? 0)
  );
}

export class KnowledgeService {
  constructor(private readonly harbor: HarborPort) {}

  private async actor(userId: string): Promise<Actor> {
    return { userId, workspaceId: await this.harbor.workspaceFor(userId) };
  }

  /** Citations of Harbor's own rules, counted for the last 30 and 60 days. */
  private async usage(
    workspaceId: string,
    snapshot: KnowledgeSnapshot
  ): Promise<Map<string, UsageCount>> {
    const byAtom = new Map<string, string>();
    for (const item of snapshot.items) {
      const atom = atomIdOfPath(item.source.path);
      if (item.source.kind === 'harbor' && atom) byAtom.set(atom, item.id);
    }
    const usage = new Map<string, UsageCount>();
    if (byAtom.size === 0) return usage;
    for (const itemId of byAtom.values())
      usage.set(itemId, { last30: 0, last60: 0 });
    const now = Date.parse(snapshot.takenAt);
    const citations = await this.harbor.citations(
      workspaceId,
      new Date(now - 60 * DAY)
    );
    for (const citation of citations) {
      const recent = citation.at.getTime() >= now - RECENT_DAYS * DAY;
      for (const atom of new Set(citation.atomIds)) {
        const itemId = byAtom.get(atom);
        const count = itemId ? usage.get(itemId) : undefined;
        if (!count) continue;
        count.last60 += 1;
        if (recent) count.last30 += 1;
      }
    }
    return usage;
  }

  async postSnapshot(
    userId: string,
    snapshot: KnowledgeSnapshot
  ): Promise<SnapshotResponse> {
    const { workspaceId } = await this.actor(userId);
    // The scanner never sends Harbor's own rules; the checks need them.
    const merged = withLiveRules(
      snapshot,
      await this.harbor.liveRules(workspaceId)
    );
    const usage = await this.usage(workspaceId, merged);
    const { findings, topics } = await buildFindings(merged, {
      embed: this.harbor.embed,
      judge: this.harbor.judge(workspaceId),
      usage,
      // Kinds below the precision bar stay hidden unless this is set: for
      // tests and for checking a fix on a real Mac before the kind is shown.
      kinds:
        process.env.HARBOR_KNOWLEDGE_ALL_KINDS === '1'
          ? FINDING_KINDS
          : undefined,
    });
    return serialized(async () => {
      const previous = await readState(workspaceId);
      const statusOf = new Map(
        previous?.findings.map((f) => [f.id, f.status]) ?? []
      );
      const kept = findings.filter(asksSomething).map((f) => ({
        ...f,
        status: statusOf.get(f.id) ?? f.status,
      }));
      const ids = new Set(kept.map((f) => f.id));
      const pending: KnowledgeState['pending'] = {};
      for (const [id, decision] of Object.entries(previous?.pending ?? {})) {
        if (ids.has(id)) {
          setOwn(pending, id, decision);
          continue;
        }
        // The scan no longer has the finding, so the app will never report
        // its files written: Harbor's side of the decision must not stay.
        const left = await this.takeBack(
          { userId, workspaceId },
          decision.harbor
        );
        if (undoCount(left) > 0) {
          logger.error(
            '[knowledge] A decision a scan dropped left Harbor changes behind',
            { findingId: id, notTakenBack: undoCount(left) }
          );
        }
      }
      const state: KnowledgeState = {
        builtAt: new Date().toISOString(),
        findings: kept,
        topics: Object.fromEntries(topics),
        pending,
        usage: Object.fromEntries(usage),
        // An edit the app is writing survives a scan; it is checked by id, not by finding.
        pendingEdits: await this.expireEdits(
          { userId, workspaceId },
          previous?.pendingEdits
        ),
      };
      await writeSnapshot(workspaceId, merged);
      await writeState(workspaceId, state);
      return { findings: kept.filter((f) => f.status === 'open').length };
    });
  }

  /** The stored snapshot with Harbor's rules as they are now, not as at the scan. */
  private async liveSnapshot(
    userId: string,
    snapshot: KnowledgeSnapshot
  ): Promise<KnowledgeSnapshot> {
    const { workspaceId } = await this.actor(userId);
    return withLiveRules(snapshot, await this.harbor.liveRules(workspaceId));
  }

  async items(
    userId: string,
    repoId: string | undefined
  ): Promise<KnowledgeItemView[]> {
    const { workspaceId } = await this.actor(userId);
    const [snapshot, state] = await Promise.all([
      readSnapshot(workspaceId),
      readState(workspaceId),
    ]);
    if (!snapshot || !state) return [];
    const live = await this.liveSnapshot(userId, snapshot);
    return itemViews(live, state.topics, state.usage, repoId);
  }

  /** Every skill each agent lists, with its use and description; empty before the first scan. */
  async skills(userId: string): Promise<SkillView[]> {
    const { workspaceId } = await this.actor(userId);
    const snapshot = await readSnapshot(workspaceId);
    return snapshot ? skillViews(snapshot) : [];
  }

  /**
   * Turns one Claude Code skill on or off. Nothing changes on Harbor's side:
   * the one `skill-setting` change goes to the desktop app, and its report to
   * `/items/edits/:editId/applied` puts it in History with its undo, the way
   * a rule's edit does.
   */
  async setSkill(
    userId: string,
    body: SkillSettingBody
  ): Promise<ItemWriteResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const [snapshot, state] = await Promise.all([
        readSnapshot(actor.workspaceId),
        readState(actor.workspaceId),
      ]);
      if (!snapshot || !state) throw notScanned();
      const skill = (snapshot.skills ?? []).find((s) => s.path === body.path);
      if (!skill) {
        throw new AppError(
          "That skill is not in Harbor's last look at this Mac. Scan again, then try once more.",
          404
        );
      }
      const locked = skillLocked(skill);
      const file = settingsFileOf(skill);
      if (locked !== null || file === null) {
        throw new AppError(locked ?? 'Harbor cannot change this skill.', 400);
      }
      const before = skill.override ?? null;
      if ((before !== 'off') === body.on) {
        throw new AppError(
          `"${skill.name}" is already ${body.on ? 'on' : 'off'}.`,
          400
        );
      }
      const edits = await this.expireEdits(actor, state.pendingEdits);
      const waiting = Object.values(edits).some(
        (edit) =>
          !edit.expired &&
          edit.changes.some(
            (c) =>
              c.type === 'skill-setting' &&
              c.path === file &&
              c.skill === skill.name
          )
      );
      if (waiting) {
        state.pendingEdits = edits;
        await writeState(actor.workspaceId, state);
        throw new AppError(
          `A change to "${skill.name}" is still waiting for the Harbor app. Finish it there, then try again.`,
          409
        );
      }
      const change: Change = {
        type: 'skill-setting',
        path: file,
        skill: skill.name,
        // On removes Harbor's entry, so Claude Code's own default applies.
        value: body.on ? null : 'off',
        before,
      };
      const editId = randomUUID();
      state.pendingEdits = {
        ...edits,
        [editId]: {
          summary: `Turned ${body.on ? 'on' : 'off'} the skill "${skill.name}"`,
          harborChanges: [],
          changes: [change],
          harbor: NO_UNDO(),
          adds: [],
          createdAt: new Date().toISOString(),
        },
      };
      await writeState(actor.workspaceId, state);
      return { changes: [change], historyId: null, editId };
    });
  }

  /**
   * Turns one Claude Code plugin on, off or back to its default, for
   * `harbor plugins`. Nothing changes on Harbor's side: the one
   * `plugin-setting` change goes back to the CLI, which writes it after its
   * own checks, and its report to `/items/edits/:editId/applied` puts it in
   * History with its undo, as a skill's setting does.
   */
  async setPlugin(
    userId: string,
    body: PluginSettingBody
  ): Promise<ItemWriteResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const state = await readState(actor.workspaceId);
      if (!state) throw notScanned();
      if (body.value === body.before) {
        throw new AppError('That plugin is already set that way.', 400);
      }
      const edits = await this.expireEdits(actor, state.pendingEdits);
      const waiting = Object.values(edits).some(
        (edit) =>
          !edit.expired &&
          edit.changes.some(
            (c) =>
              c.type === 'plugin-setting' &&
              c.path === body.path &&
              c.plugin === body.plugin
          )
      );
      if (waiting) {
        state.pendingEdits = edits;
        await writeState(actor.workspaceId, state);
        throw new AppError(
          `A change to the plugin "${body.plugin}" is still waiting to be written. Finish it, then try again.`,
          409
        );
      }
      const change: Change = {
        type: 'plugin-setting',
        path: body.path,
        plugin: body.plugin,
        value: body.value,
        before: body.before,
      };
      const name = body.plugin.split('@')[0] ?? body.plugin;
      const editId = randomUUID();
      state.pendingEdits = {
        ...edits,
        [editId]: {
          summary:
            body.value === null
              ? `Put the plugin "${name}" back to its default`
              : `Turned ${body.value ? 'on' : 'off'} the plugin "${name}"`,
          harborChanges: [],
          changes: [change],
          harbor: NO_UNDO(),
          adds: [],
          createdAt: new Date().toISOString(),
        },
      };
      await writeState(actor.workspaceId, state);
      return { changes: [change], historyId: null, editId };
    });
  }

  /** `GET /skills/file`: a skill's whole SKILL.md, as the last scan read it. */
  async skillFile(userId: string, path: string): Promise<SkillFileResponse> {
    const { workspaceId } = await this.actor(userId);
    const snapshot = await readSnapshot(workspaceId);
    if (!snapshot) throw notScanned();
    const text = skillTexts(snapshot).get(path);
    if (text === undefined) {
      throw new AppError(
        "Harbor does not have this skill's file from its last look at this Mac. Scan again, then open it once more.",
        404
      );
    }
    return { path, text };
  }

  /** `PATCH /skills/file`: the skill's SKILL.md, rewritten whole by the app. */
  async editSkill(
    userId: string,
    body: SkillEditBody
  ): Promise<ItemWriteResponse> {
    return this.skillWrite(userId, (snapshot) => {
      const skill = changeableSkill(snapshot, body.path, 'file');
      const before = skillTexts(snapshot).get(skill.path);
      if (before === undefined) {
        throw new AppError(
          'Harbor does not have the current text of this skill. Scan again, then edit.',
          409
        );
      }
      if (before === body.text) {
        throw new AppError('The new text is the same as the old one.', 400);
      }
      // A linked skill's edit goes to the shared file it links to, and the app's sheet names that file.
      return {
        changes: [
          {
            type: 'file-edit',
            path: skillEditPath(skill),
            before,
            after: body.text,
          },
        ],
        summary: `Edited the skill "${skill.name}"`,
      };
    });
  }

  /** `POST /skills`: a new Claude Code skill, in its own folder. */
  async createSkill(
    userId: string,
    body: SkillCreateBody
  ): Promise<ItemWriteResponse> {
    return this.skillWrite(userId, (snapshot) => {
      const place = placeOf(snapshot, body.repoId);
      const path = skillPathIn(place.base, body.name);
      refuseTaken(snapshot, path, body.name, place.inWords);
      return {
        changes: [
          {
            type: 'skill-create',
            path,
            text: skillText(body.name, body.description, body.body),
          },
        ],
        summary: `Added the skill "${body.name}" ${place.inWords}`,
      };
    });
  }

  /** `POST /skills/remove`: the skill's whole folder goes; Undo brings it back. */
  async removeSkill(
    userId: string,
    body: SkillRemoveBody
  ): Promise<ItemWriteResponse> {
    return this.skillWrite(userId, (snapshot) => {
      const skill = changeableSkill(snapshot, body.path, 'folder');
      return {
        changes: [{ type: 'skill-remove', path: skill.path }],
        summary: `Removed the skill "${skill.name}"`,
      };
    });
  }

  /** `POST /skills/move`: the skill's whole folder goes to Everywhere or a project. */
  async moveSkill(
    userId: string,
    body: SkillMoveBody
  ): Promise<ItemWriteResponse> {
    return this.skillWrite(userId, (snapshot) => {
      const skill = changeableSkill(snapshot, body.path, 'folder');
      const folder = skillFolderOf(skill.path)!;
      const place = placeOf(snapshot, body.repoId);
      if (place.base === folder.base) {
        throw new AppError(`"${skill.name}" is already ${place.inWords}.`, 400);
      }
      const to = skillPathIn(place.base, folder.name);
      refuseTaken(snapshot, to, folder.name, place.inWords);
      return {
        changes: [{ type: 'skill-move', path: skill.path, to }],
        summary: `Moved the skill "${skill.name}" to ${place.label}`,
      };
    });
  }

  /**
   * A skill write: nothing changes on Harbor's side, the file changes go to
   * the desktop app with an edit id, and its report to
   * `/items/edits/:editId/applied` puts the change in History with its undo.
   * A skill another change is still waiting on is refused.
   */
  private async skillWrite(
    userId: string,
    build: (snapshot: KnowledgeSnapshot) => {
      changes: Change[];
      summary: string;
    }
  ): Promise<ItemWriteResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const [snapshot, state] = await Promise.all([
        readSnapshot(actor.workspaceId),
        readState(actor.workspaceId),
      ]);
      if (!snapshot || !state) throw notScanned();
      const { changes, summary } = build(snapshot);
      const edits = await this.expireEdits(actor, state.pendingEdits);
      const touched = new Set(changes.flatMap(skillPathsOf));
      const waiting = Object.values(edits).some(
        (edit) =>
          !edit.expired &&
          edit.changes.some((c) =>
            skillPathsOf(c).some((path) => touched.has(path))
          )
      );
      state.pendingEdits = edits;
      if (waiting) {
        await writeState(actor.workspaceId, state);
        throw new AppError(
          'A change to this skill is still waiting for the Harbor app. Finish it there, then try again.',
          409
        );
      }
      const editId = randomUUID();
      state.pendingEdits = {
        ...edits,
        [editId]: {
          summary,
          harborChanges: [],
          changes,
          harbor: NO_UNDO(),
          adds: [],
          createdAt: new Date().toISOString(),
        },
      };
      await writeState(actor.workspaceId, state);
      return { changes, historyId: null, editId };
    });
  }

  async findings(
    userId: string,
    repoId: string | undefined,
    status: FindingStatus | undefined
  ): Promise<Finding[]> {
    const { workspaceId } = await this.actor(userId);
    const [snapshot, state] = await Promise.all([
      readSnapshot(workspaceId),
      readState(workspaceId),
    ]);
    if (!snapshot || !state) return [];
    const live = await this.liveSnapshot(userId, snapshot);
    return stillTrue(state.findings, live).filter(
      (f) =>
        (repoId === undefined || f.repoId === repoId) &&
        (status === undefined || f.status === status)
    );
  }

  /** Open "broken" findings as guardrails to add, most-run command first. */
  async ranAgainstRules(userId: string): Promise<RanAgainstRule[]> {
    const [findings, items] = await Promise.all([
      this.findings(userId, undefined, 'open'),
      this.items(userId, undefined),
    ]);
    return ranAgainstRules(findings, items);
  }

  async cost(
    userId: string,
    agent: AgentId | undefined,
    repoId: string | undefined
  ): Promise<CostResponse> {
    const { workspaceId } = await this.actor(userId);
    const [snapshot, state] = await Promise.all([
      readSnapshot(workspaceId),
      readState(workspaceId),
    ]);
    if (!snapshot || !state) throw notScanned();
    const harbor = await this.harbor.promptStats(
      workspaceId,
      new Date(Date.now() - RECENT_DAYS * DAY)
    );
    const view = costView(
      snapshot,
      state.findings,
      state.usage,
      harbor,
      agent,
      repoId
    );
    if (!view) {
      throw new AppError(
        `Harbor has not measured ${agent ?? 'that agent'} in ${repoId ?? 'that project'} yet. Scan that project first.`,
        404
      );
    }
    return view;
  }

  async map(userId: string, repoId: string | undefined): Promise<MapResponse> {
    const { workspaceId } = await this.actor(userId);
    const [snapshot, state] = await Promise.all([
      readSnapshot(workspaceId),
      readState(workspaceId),
    ]);
    if (!snapshot || !state) throw notScanned();
    const view = mapView(snapshot, state.findings, state.topics, repoId);
    if (!view) {
      throw new AppError(
        `There is no map for ${repoId ?? 'that project'} yet. Scan that project first.`,
        404
      );
    }
    return view;
  }

  async summary(userId: string): Promise<KnowledgeSummary> {
    const { workspaceId } = await this.actor(userId);
    const [snapshot, state] = await Promise.all([
      readSnapshot(workspaceId),
      readState(workspaceId),
    ]);
    if (!snapshot) return summaryView(null, state?.findings ?? []);
    const live = await this.liveSnapshot(userId, snapshot);
    return summaryView(live, stillTrue(state?.findings ?? [], live));
  }

  async history(userId: string): Promise<HistoryEntry[]> {
    const { workspaceId } = await this.actor(userId);
    return (await readHistory(workspaceId)).map(toHistoryEntry);
  }

  /** Applies Harbor-side changes in order; on a failure, takes back what it made and rethrows. */
  private async applyHarbor(
    actor: Actor,
    changes: readonly Change[],
    repos: readonly KnowledgeRepo[]
  ): Promise<HarborUndo> {
    const made: HarborUndo = { conventionIds: [], guardrailIds: [] };
    const repoOf = (id: string | null): KnowledgeRepo | null => {
      if (id === null) return null;
      const repo = repos.find((r) => r.id === id);
      if (!repo) {
        throw new AppError(
          `The last scan has no project "${id}". Scan again, then choose again.`,
          409
        );
      }
      return repo;
    };
    try {
      for (const change of changes) {
        if (change.type === 'harbor-rule') {
          made.conventionIds.push(
            await this.harbor.createRule(
              actor,
              change.text,
              repoOf(change.repoId)
            )
          );
        } else if (change.type === 'guardrail') {
          made.guardrailIds.push(
            await this.harbor.createGuardrail(
              actor,
              {
                pattern: change.pattern,
                message: change.message,
                mode: change.mode,
              },
              repoOf(change.repoId)
            )
          );
        }
      }
    } catch (error) {
      await this.takeBack(actor, made);
      throw error;
    }
    return made;
  }

  /**
   * Undoes what `made` lists, every step even when one fails; each failure
   * is logged, never thrown over the error that caused the take-back.
   * Returns what could not be undone.
   */
  private async takeBack(actor: Actor, made: HarborUndo): Promise<HarborUndo> {
    const left = NO_UNDO();
    const failed = (what: string, id: string, error: unknown): void => {
      logger.error(`[knowledge] Could not undo ${what}`, {
        id,
        error: error instanceof Error ? error.message : 'unknown',
      });
    };
    for (const id of made.conventionIds) {
      await this.harbor.retireRule(actor, id).catch((error: unknown) => {
        failed('a rule Harbor made', id, error);
        left.conventionIds.push(id);
      });
    }
    for (const id of made.guardrailIds) {
      await this.harbor.removeGuardrail(actor, id).catch((error: unknown) => {
        failed('a guardrail Harbor made', id, error);
        left.guardrailIds.push(id);
      });
    }
    for (const edit of made.edits ?? []) {
      await this.harbor
        .editRule(actor, edit.conventionId, edit.before)
        .catch((error: unknown) => {
          failed('a rule edit', edit.conventionId, error);
          left.edits?.push(edit);
        });
    }
    for (const id of made.retired ?? []) {
      await this.harbor.restoreRule(actor, id).catch((error: unknown) => {
        failed('a rule Harbor retired', id, error);
        left.retired = [...(left.retired ?? []), id];
      });
    }
    return left;
  }

  /** Adds a history entry, newest first. Runs inside `serialized`. */
  private async record(
    entry: Omit<StoredHistoryEntry, 'id' | 'at' | 'undoneAt'>
  ): Promise<string> {
    const ws = entry.workspaceId;
    if (ws === null) {
      throw new AppError(
        'A History entry needs the workspace it was made in.',
        500
      );
    }
    const stored: StoredHistoryEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      undoneAt: null,
      ...entry,
    };
    await writeHistory(ws, [stored, ...(await readHistory(ws))]);
    return stored.id;
  }

  /** Closes a finding: done, with a history entry. Runs inside `serialized`. */
  private async close(
    state: KnowledgeState,
    finding: Finding,
    decision: { optionId: string; itemIds?: string[] },
    harbor: HarborUndo,
    workspaceId: string,
    snapshot: KnowledgeSnapshot | null
  ): Promise<string> {
    const option = finding.options.find((o) => o.id === decision.optionId);
    const all = (option?.changes ?? []).filter((c) => c.type !== 'none');
    const changes = decision.itemIds
      ? narrowed(finding, all, decision.itemIds, snapshot)
      : all;
    const label = option?.label ?? decision.optionId;
    const entryId = await this.record({
      findingId: finding.id,
      summary: !decision.itemIds
        ? `${label}: ${finding.short}`
        : changes.every((c) => c.type === 'skill-setting')
          ? // The label names the whole set ("Turn off 2 skills"); a pick
            // of some of them says how many it changed.
            option?.id === 'off'
            ? `Turned off ${changes.length} of ${all.length} skills: ${finding.short}`
            : `${label}, ${changes.length} of ${all.length} skills: ${finding.short}`
          : `Sent ${pickedRules(finding, decision.itemIds, snapshot)} of ${finding.evidence.length} rules: ${finding.short}`,
      changes,
      undo: undoOf(changes, snapshot ? snapshotFiles(snapshot) : new Map()),
      workspaceId,
      harbor,
    });
    finding.status = 'done';
    delete state.pending[finding.id];
    const hasFileChanges = changes.some(isFileChange);
    let snapshotDirty = false;
    if (snapshot && hasFileChanges) {
      const moves = afterWrite(snapshot, changes, []);
      moveItemIds(state, moves);
      snapshotDirty = true;
    }
    if (snapshot && setSkillOverrides(snapshot, changes)) {
      snapshotDirty = true;
    }
    await writeState(workspaceId, state);
    if (snapshot && snapshotDirty) {
      await writeSnapshot(workspaceId, snapshot);
    }
    return entryId;
  }

  async decide(
    userId: string,
    id: string,
    optionId: string,
    itemIds?: string[]
  ): Promise<DecisionResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const [state, snapshot] = await Promise.all([
        readState(actor.workspaceId),
        readSnapshot(actor.workspaceId),
      ]);
      if (!state) throw notScanned();
      const finding = findingOr404(state, id);
      const option = finding.options.find((o) => o.id === optionId);
      if (!option) {
        throw new AppError(
          `"${optionId}" is not one of the choices for this finding. Pick one of: ${finding.options.map((o) => o.id).join(', ')}.`,
          400
        );
      }
      if (finding.status !== 'open') {
        throw new AppError('This was already decided. Reload the list.', 409);
      }
      if (option.id === 'pick' && !itemIds) {
        throw new AppError(
          'Pick at least one rule to send, then choose again.',
          400
        );
      }
      const changes = itemIds
        ? narrowed(finding, option.changes, itemIds, snapshot)
        : option.changes;
      if (itemIds && changes.length === 0) {
        throw new AppError(
          'None of the rules picked has anything to send. Pick again.',
          400
        );
      }
      // A second choice before the first was applied replaces it.
      const earlier = ownValue(state.pending, id);
      if (earlier) await this.takeBack(actor, earlier.harbor);
      delete state.pending[id];

      const harbor = await this.applyHarbor(
        actor,
        changes,
        snapshot?.repos ?? []
      );
      const files = changes.filter(isFileChange);
      if (files.length === 0) {
        await this.close(
          state,
          finding,
          { optionId, itemIds },
          harbor,
          actor.workspaceId,
          snapshot
        );
        return { changes: [] };
      }
      setOwn(state.pending, id, {
        optionId,
        ...(itemIds ? { itemIds } : {}),
        decidedAt: new Date().toISOString(),
        harbor,
      });
      await writeState(actor.workspaceId, state);
      return { changes: files };
    });
  }

  /**
   * Skip takes an open card off the list; `skipped: false` (its Undo) puts it
   * back. Nothing else changes, so nothing goes into History. Asking for the
   * status a card already has is a no-op, so a double click is harmless.
   */
  async skip(
    userId: string,
    id: string,
    skipped: boolean
  ): Promise<{ status: FindingStatus }> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const state = await readState(actor.workspaceId);
      if (!state) throw notScanned();
      const finding = findingOr404(state, id);
      const wanted: FindingStatus = skipped ? 'skipped' : 'open';
      if (finding.status === wanted) return { status: wanted };
      if (finding.status === 'done') {
        throw new AppError(
          'This was already decided, so there is nothing to skip. Undo it in History to decide again.',
          409
        );
      }
      if (ownValue(state.pending, id)) {
        throw new AppError(
          'A choice for this is still being written to your files. Wait for it to finish, then skip.',
          409
        );
      }
      finding.status = wanted;
      await writeState(actor.workspaceId, state);
      return { status: wanted };
    });
  }

  async applied(
    userId: string,
    id: string,
    body: AppliedBody
  ): Promise<AppliedResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const [state, snapshot] = await Promise.all([
        readState(actor.workspaceId),
        readSnapshot(actor.workspaceId),
      ]);
      if (!state) throw notScanned();
      const finding = findingOr404(state, id);
      const pending = ownValue(state.pending, id);
      if (!body.ok) {
        if (pending) {
          await this.takeBack(actor, pending.harbor);
          delete state.pending[id];
          await writeState(actor.workspaceId, state);
        }
        logger.warn('[knowledge] The desktop app could not apply a decision', {
          findingId: id,
          error: body.error,
        });
        return { status: finding.status, historyId: null };
      }
      if (finding.status === 'done' && !pending) {
        const last = (await readHistory(actor.workspaceId)).find(
          (h) => h.findingId === id && h.undoneAt === null
        );
        return { status: 'done', historyId: last?.id ?? null };
      }
      if (!pending) {
        throw new AppError(
          'Nothing was chosen here yet. Choose an option first.',
          409
        );
      }
      const historyId = await this.close(
        state,
        finding,
        { optionId: pending.optionId, itemIds: pending.itemIds },
        pending.harbor,
        actor.workspaceId,
        snapshot
      );
      return { status: 'done', historyId };
    });
  }

  /**
   * Edits one rule, and with `alsoIds` its other copies, in one change. A
   * Harbor rule is rewritten here, through the rule path Harbor's rules page
   * uses. Rules in files come back as `file-edit`s for the desktop app, one per
   * file, built from the file text the scanner sent. With no file to write,
   * the change goes into History now; otherwise it waits for the app's
   * report, and a Cancel takes the Harbor side back.
   */
  async editItem(
    userId: string,
    id: string,
    text: string,
    alsoIds: readonly string[] = []
  ): Promise<ItemEditResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const snapshot = await readSnapshot(actor.workspaceId);
      if (!snapshot) throw notScanned();
      // Harbor's rules as they are now: one added since the scan is editable too.
      const live = withLiveRules(
        snapshot,
        await this.harbor.liveRules(actor.workspaceId)
      );
      const next = text.trim();
      const ids = [...new Set([id, ...alsoIds])];
      const items = ids.map((itemId) => itemOr404(live, itemId));
      const toEdit = items.filter((item) => item.text !== next);
      if (toEdit.length === 0) {
        throw new AppError('The new text is the same as the old one.', 400);
      }
      const waitingOn = await readState(actor.workspaceId);
      if (waitingOn)
        refuseWaiting(
          waitingOn,
          live,
          toEdit.map((item) => item.id)
        );

      const inHarbor: { item: KnowledgeItem; conventionId: string }[] = [];
      const inFiles: KnowledgeItem[] = [];
      for (const item of toEdit) {
        const conventionId = conventionIdOfPath(item.source.path);
        if (item.source.kind === 'harbor' && conventionId) {
          inHarbor.push({ item, conventionId });
          continue;
        }
        if (!isLineEditable(item.source.kind)) {
          throw new AppError(
            `Harbor cannot edit a rule in ${SOURCE_LABEL[item.source.kind]} line by line. Open the file and edit it there.`,
            400
          );
        }
        inFiles.push(item);
      }

      // Every file's new text is worked out before anything is changed, so a
      // file that cannot be edited stops the whole change.
      const files = snapshotFiles(snapshot);
      const byPath = new Map<string, KnowledgeItem[]>();
      for (const item of inFiles) {
        byPath.set(item.source.path, [
          ...(byPath.get(item.source.path) ?? []),
          item,
        ]);
      }
      const changes: Change[] = [];
      for (const [path, inFile] of byPath) {
        const before = files.get(path);
        const after =
          before === undefined
            ? null
            : editLines(
                before,
                inFile.map((item) => ({ item, replace: next }))
              );
        if (before === undefined || after === null) {
          throw new AppError(
            `Harbor does not have the current text of ${fileName(path)}, or the line moved. Scan again, then edit.`,
            409
          );
        }
        changes.push({ type: 'file-edit', path, before, after });
      }

      const harborEdits = inHarbor.map(({ item, conventionId }) => ({
        conventionId,
        before: item.text,
      }));
      for (const { conventionId } of inHarbor) {
        await this.harbor.editRule(actor, conventionId, next);
      }
      // A Harbor rule's id follows its text: its use counts and topic follow it.
      if (waitingOn && inHarbor.length > 0) {
        moveItemIds(
          waitingOn,
          inHarbor.map(({ item, conventionId }) => ({
            from: item.id,
            to: harborItemId(conventionId, next),
          }))
        );
        await writeState(actor.workspaceId, waitingOn);
      }

      const first = toEdit[0]!;
      const where =
        changes.length === 0
          ? 'a Harbor rule'
          : changes.length === 1 && inHarbor.length === 0
            ? fileName([...byPath.keys()][0]!)
            : `${toEdit.length} copies of a rule`;
      const summary = `Edited ${where}: ${quote(first.text, 40)} now says ${quote(next, 40)}`;

      if (changes.length === 0) {
        const historyId = await this.record({
          findingId: null,
          summary,
          changes: [],
          undo: [],
          workspaceId: actor.workspaceId,
          harbor: { ...NO_UNDO(), edits: harborEdits },
        });
        // Harbor's rules are read live on every request, not from the snapshot.
        return { changes: [], historyId, editId: null };
      }

      const state = await readState(actor.workspaceId);
      if (!state) throw notScanned();
      const textEdits = inFiles.map((item) => ({ itemId: item.id, to: next }));
      const editId = randomUUID();
      state.pendingEdits = {
        ...(await this.expireEdits(actor, state.pendingEdits)),
        [editId]: {
          summary,
          harborChanges: [],
          changes,
          harbor: { ...NO_UNDO(), edits: harborEdits },
          adds: [],
          ...(textEdits.length === 1
            ? { textEdit: textEdits[0]! }
            : { textEdits }),
          itemIds: toEdit.map((item) => item.id),
          createdAt: new Date().toISOString(),
        },
      };
      await writeState(actor.workspaceId, state);
      return { changes, historyId: null, editId };
    });
  }

  /**
   * The desktop app wrote (or could not write) a rule edit from
   * `PATCH /items/:id`. On `ok` the edit goes into History, its undo the
   * reverse file-edit, and the stored snapshot takes the new text.
   */
  async editApplied(
    userId: string,
    editId: string,
    body: AppliedBody
  ): Promise<EditAppliedResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const state = await readState(actor.workspaceId);
      const edits = await this.expireEdits(actor, state?.pendingEdits);
      const edit = ownValue(edits, editId);
      if (!state || !edit) {
        // What expireEdits took back or dropped is saved even so.
        if (state) {
          state.pendingEdits = edits;
          await writeState(actor.workspaceId, state);
        }
        throw new AppError(
          'Harbor has no change waiting with that id. It was already reported, or more than a week has passed. Make the change again.',
          404
        );
      }
      delete edits[editId];
      state.pendingEdits = edits;
      if (!body.ok) {
        // The files were not written, so Harbor's side must not stay either
        // (an expired write's side is already taken back).
        const left = edit.expired
          ? NO_UNDO()
          : await this.takeBack(actor, edit.harbor);
        await writeState(actor.workspaceId, state);
        logger.warn('[knowledge] The desktop app could not write a change', {
          editId,
          error: body.error,
          notTakenBack: undoCount(left),
        });
        return { historyId: null };
      }
      if (edit.expired) {
        // The app wrote after the hour: what it wrote wins, so Harbor's side
        // taken back at the hour is made again.
        const notRedone = await this.redo(actor, edit.expired.takenBack);
        if (notRedone > 0) {
          logger.error(
            '[knowledge] A late write could not make all of the Harbor side again',
            { editId, notRedone }
          );
        }
      }
      const snapshot = await readSnapshot(actor.workspaceId);
      // The rules in files whose text this change rewrote: one, or every
      // copy saved together.
      const edited = textEditsOf(edit).flatMap((textEdit) => {
        const item = snapshot?.items.find((i) => i.id === textEdit.itemId);
        return item && isLineEditable(item.source.kind)
          ? [{ item, to: textEdit.to }]
          : [];
      });
      const retexts: Retext[] = edited.map(({ item, to }) => ({
        path: item.source.path,
        line: item.source.line,
        before: item.text,
        after: to,
      }));
      const historyId = await this.record({
        findingId: null,
        summary: edit.summary,
        changes: [...edit.harborChanges, ...edit.changes],
        undo: undoOf(
          edit.changes,
          snapshot ? snapshotFiles(snapshot) : new Map(),
          snapshot ? skillTexts(snapshot) : new Map()
        ),
        workspaceId: actor.workspaceId,
        harbor: edit.harbor,
        ...(retexts.length > 0 ? { retexts } : {}),
      });
      if (snapshot) {
        for (const { item, to } of edited) {
          retextItem(snapshot, item.source, item.text, to);
        }
        // The edited rule's id follows its new text (QA finding 11).
        moveItemIds(state, afterWrite(snapshot, edit.changes, edit.adds));
        setSkillOverrides(snapshot, edit.changes);
        afterSkillWrite(snapshot, edit.changes);
        await writeSnapshot(actor.workspaceId, snapshot);
      }
      await writeState(actor.workspaceId, state);
      return { historyId };
    });
  }

  /** The writes still waiting for a report, oldest first, with their file changes. */
  async waitingEdits(userId: string): Promise<WaitingEditsResponse> {
    const actor = await this.actor(userId);
    const state = await readState(actor.workspaceId);
    const edits = Object.entries(unexpired(state?.pendingEdits))
      .map(([editId, edit]) => ({
        editId,
        createdAt: edit.createdAt,
        changes: edit.changes,
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { edits };
  }

  /**
   * The writes to keep. One the app has not reported within the hour has its
   * Harbor side taken back (the app may never write) and is kept, marked
   * expired, for a week: a late ok still lands. After the week it is dropped.
   * Runs inside `serialized`.
   */
  private async expireEdits(
    actor: Actor,
    edits: Record<string, PendingEdit> | undefined
  ): Promise<Record<string, PendingEdit>> {
    const kept: Record<string, PendingEdit> = {};
    const live = unexpired(edits);
    const dropBefore = Date.now() - EXPIRED_KEEP_MS;
    for (const [id, edit] of Object.entries(edits ?? {})) {
      if (!isWrite(edit)) continue;
      const tooOld = Date.parse(edit.createdAt) < dropBefore;
      if (ownValue(live, id) !== undefined || edit.expired) {
        if (!tooOld) setOwn(kept, id, edit);
        continue;
      }
      const made = edit.harbor ?? NO_UNDO();
      const left = await this.takeBack(actor, made);
      if (undoCount(left) > 0) {
        logger.error(
          '[knowledge] An expired write left Harbor changes behind',
          { editId: id }
        );
      }
      if (tooOld) continue;
      setOwn(kept, id, {
        ...edit,
        expired: {
          at: new Date().toISOString(),
          takenBack: undoneOf(made, left),
        },
      });
    }
    return kept;
  }

  /**
   * Makes again what `expireEdits` took back, for a write the app reported ok
   * after the hour. Returns how much could not be made again.
   */
  private async redo(actor: Actor, undone: HarborUndo): Promise<number> {
    let failed = 0;
    const fail = (what: string, id: string, error: unknown): void => {
      failed += 1;
      logger.error(`[knowledge] Could not make again ${what}`, {
        id,
        error: error instanceof Error ? error.message : 'unknown',
      });
    };
    for (const id of undone.conventionIds) {
      await this.harbor
        .restoreRule(actor, id)
        .catch((error: unknown) => fail('a rule Harbor made', id, error));
    }
    for (const id of undone.retired ?? []) {
      await this.harbor
        .retireRule(actor, id)
        .catch((error: unknown) => fail('a rule retirement', id, error));
    }
    // Writes never make guardrails or edit Harbor rules' text, so a taken
    // back one cannot be made again; say so rather than drop it quietly.
    for (const id of undone.guardrailIds) {
      fail('a guardrail', id, new Error('guardrails are not made by writes'));
    }
    for (const edit of undone.edits ?? []) {
      fail(
        'a rule edit',
        edit.conventionId,
        new Error('rule edits are not made by writes')
      );
    }
    return failed;
  }

  /** Makes and retires the plan's Harbor rules; on a failure, takes back what it did and rethrows. */
  private async applyPlan(
    actor: Actor,
    plan: WritePlan,
    repos: readonly KnowledgeRepo[]
  ): Promise<HarborUndo> {
    const made: HarborUndo = { ...NO_UNDO(), retired: [] };
    try {
      for (const { conventionId } of plan.retires) {
        await this.harbor.retireRule(actor, conventionId);
        made.retired!.push(conventionId);
      }
      for (const create of plan.creates) {
        const repo =
          create.repoId === null
            ? null
            : (repos.find((r) => r.id === create.repoId) ?? null);
        made.conventionIds.push(
          await this.harbor.createRule(actor, create.text, repo)
        );
      }
    } catch (error) {
      await this.takeBack(actor, made);
      throw error;
    }
    return made;
  }

  /**
   * Adds, removes or moves rules as one change: Harbor's side now, the file
   * side handed to the desktop app with an edit id, and one History entry
   * once it is all done. `ops` is built from the snapshot with Harbor's rules
   * as they are now.
   */
  private async write(
    userId: string,
    build: (live: KnowledgeSnapshot) => {
      ops: ItemOp[];
      summary: string;
      /** Write nothing: the person is asked something first. */
      stop?: boolean;
    }
  ): Promise<ItemWriteResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const [snapshot, state] = await Promise.all([
        readSnapshot(actor.workspaceId),
        readState(actor.workspaceId),
      ]);
      if (!snapshot || !state) throw notScanned();
      const live = withLiveRules(
        snapshot,
        await this.harbor.liveRules(actor.workspaceId)
      );
      const { ops, summary, stop } = build(live);
      if (stop) return { changes: [], historyId: null, editId: null };
      const itemIds = ops.flatMap((op) =>
        op.kind === 'create' ? [] : [op.item.id]
      );
      refuseWaiting(state, live, itemIds);
      const plan = planWrites(live, snapshotFiles(snapshot), ops);
      const harborChanges: Change[] = plan.creates.map((c) => ({
        type: 'harbor-rule',
        text: c.text,
        repoId: c.repoId,
      }));
      const harbor = await this.applyPlan(actor, plan, snapshot.repos);
      if (plan.changes.length === 0) {
        const historyId = await this.record({
          findingId: null,
          summary,
          changes: harborChanges,
          undo: [],
          workspaceId: actor.workspaceId,
          harbor,
        });
        return { changes: [], historyId, editId: null };
      }
      const editId = randomUUID();
      state.pendingEdits = {
        ...(await this.expireEdits(actor, state.pendingEdits)),
        [editId]: {
          summary,
          harborChanges,
          changes: plan.changes,
          harbor,
          adds: plan.adds,
          itemIds,
          createdAt: new Date().toISOString(),
        },
      };
      await writeState(actor.workspaceId, state);
      return { changes: plan.changes, historyId: null, editId };
    });
  }

  /** `POST /items`: a new rule, in Harbor or in a rules file. */
  async createItem(
    userId: string,
    body: ItemCreateBody
  ): Promise<ItemWriteResponse> {
    return this.write(userId, () => ({
      ops: [{ kind: 'create', text: body.text, to: body.target }],
      summary: `Added ${quote(body.text, 40)} to ${targetName(body.target)}`,
    }));
  }

  /** `DELETE /items/:id`: a Harbor rule is retired; a rule in a file or a note is removed. */
  async deleteItem(userId: string, id: string): Promise<ItemWriteResponse> {
    return this.write(userId, (live) => {
      const item = itemOr404(live, id);
      return {
        ops: [{ kind: 'delete', item }],
        summary: `Removed ${quote(item.text, 40)} from ${placeName(item)}`,
      };
    });
  }

  /** `POST /items/:id/move`: out of where it is, into `to`, as one change. */
  async moveItem(
    userId: string,
    id: string,
    to: ItemTarget
  ): Promise<ItemWriteResponse> {
    return this.write(userId, (live) => {
      const item = itemOr404(live, id);
      return {
        ops: [{ kind: 'move', item, to }],
        summary: `Moved ${quote(item.text, 40)} from ${placeName(item)} to ${targetName(to)}`,
      };
    });
  }

  /** `POST /items/bulk`: many rules removed or moved as one change. */
  async bulkItems(
    userId: string,
    body: ItemBulkBody
  ): Promise<ItemWriteResponse> {
    return this.write(userId, (live) => {
      const picked = [...new Set(body.ids)].map((id) => itemOr404(live, id));
      const count = (n: number): string => `${n} ${n === 1 ? 'rule' : 'rules'}`;
      if (body.action === 'delete') {
        return {
          ops: picked.map((item) => ({ kind: 'delete' as const, item })),
          summary: `Removed ${count(picked.length)}`,
        };
      }
      const to = body.to!;
      // A rule already there is left as it is, so a mixed pick still moves the rest.
      const items = picked.filter((item) => !isAt(item, to));
      if (items.length === 0) {
        throw new AppError(
          `${picked.length === 1 ? 'That rule is' : 'Those rules are'} already in ${targetName(to)}.`,
          400
        );
      }
      return {
        ops: items.map((item) => ({ kind: 'move' as const, item, to })),
        summary: `Moved ${count(items.length)} to ${targetName(to)}`,
      };
    });
  }

  /**
   * `POST /items/relocate`: give rules to one agent or every agent, or move
   * them, as one change (`relocate.ts` decides what). When a folder's rule
   * would reach its whole project and `widen` is not set, nothing is written
   * and the question comes back.
   */
  async relocateItems(
    userId: string,
    body: ItemRelocateBody
  ): Promise<ItemRelocateResponse> {
    const planned: { plan?: RelocatePlan } = {};
    const answer = await this.write(userId, (live) => {
      const plan = planRelocate(
        live.items,
        body.ids,
        body.to,
        live.files,
        live
      );
      planned.plan = plan;
      return {
        ops: plan.ops,
        summary: plan.summary,
        stop: plan.widen !== null && body.widen !== true,
      };
    });
    const { plan } = planned;
    if (!plan) throw new AppError('Harbor could not plan that move.', 500);
    return {
      ...answer,
      placed: plan.placed,
      summary: plan.summary,
      widen: body.widen === true ? null : plan.widen,
    };
  }

  /**
   * Undoes one History entry: the Harbor side here, the file side handed
   * back for the desktop app. A finding the entry closed opens again. If part
   * of the Harbor side cannot be undone, the entry keeps only that part and
   * stays not undone, so trying again finishes the job.
   */
  async undo(userId: string, historyId: string): Promise<UndoResponse> {
    const actor = await this.actor(userId);
    return serialized(async () => {
      const history = await readHistory(actor.workspaceId);
      const entry = history.find((h) => h.id === historyId);
      if (!entry) {
        throw new AppError(
          'That change is not in History any more. Reload History.',
          404
        );
      }
      if (entry.undoneAt !== null) {
        throw new AppError('This change was already undone.', 409);
      }
      if (
        entry.workspaceId !== null &&
        entry.workspaceId !== actor.workspaceId
      ) {
        throw new AppError(
          'This change was made in another workspace, so it cannot be undone from this one.',
          403
        );
      }
      const left = await this.takeBack(actor, entry.harbor);
      const failures = undoCount(left);
      if (failures > 0) {
        entry.harbor = left;
        await writeHistory(actor.workspaceId, history);
        throw new AppError(
          `Harbor could not undo ${failures} of its changes. Try again; what was already undone stays undone.`,
          502
        );
      }
      const edits = entry.harbor.edits ?? [];
      entry.harbor = NO_UNDO();
      entry.undoneAt = new Date().toISOString();
      await writeHistory(actor.workspaceId, history);

      // The stored snapshot shows the rules' text and the files' text, so
      // the next edit is built on what is on disk again: put both back.
      const retexts = entry.retexts ?? [];
      const fileUndo = entry.undo.filter(
        (c) => c.type === 'file-edit' || c.type === 'file-delete'
      );
      const skillUndo = entry.undo.filter((c) => c.type === 'skill-setting');
      const folderUndo = entry.undo.filter(
        (c) =>
          c.type === 'skill-create' ||
          c.type === 'skill-remove' ||
          c.type === 'skill-move'
      );
      const touched =
        edits.length > 0 ||
        retexts.length > 0 ||
        fileUndo.length > 0 ||
        skillUndo.length > 0 ||
        folderUndo.length > 0;
      const snapshot = touched ? await readSnapshot(actor.workspaceId) : null;
      let moves: IdMove[] = [];
      const state = await readState(actor.workspaceId);
      if (snapshot) {
        for (const edit of edits) {
          const item = snapshot.items.find(
            (i) => conventionIdOfPath(i.source.path) === edit.conventionId
          );
          if (item) item.text = edit.before;
        }
        for (const back of retexts) {
          retextItem(snapshot, back, back.after, back.before);
        }
        moves = afterWrite(snapshot, fileUndo, []);
        setSkillOverrides(snapshot, skillUndo);
        // A SKILL.md edit and a skill folder, in the order they are undone.
        afterSkillWrite(snapshot, entry.undo);
        if (state) moveItemIds(state, moves);
        await writeSnapshot(actor.workspaceId, snapshot);
      }
      const finding = state?.findings.find((f) => f.id === entry.findingId);
      if (finding) finding.status = 'open';
      if (state && (finding || moves.length > 0))
        await writeState(actor.workspaceId, state);
      return { changes: entry.undo, undoneAt: entry.undoneAt };
    });
  }
}
