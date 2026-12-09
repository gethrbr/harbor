/**
 * Writes from What your agents know: add a rule, remove one, move one, and the
 * same for many at once, on the item routes (`POST /items`, `DELETE /items/:id`,
 * `POST /items/:id/move`, `POST /items/bulk`), a skill turned on or off
 * (`POST /skills/setting`), a skill edited, added, removed or moved
 * (`PATCH /skills/file`, `POST /skills`, `/skills/remove`, `/skills/move`),
 * and rules given or moved (`POST /items/relocate`, which decides where on
 * the server, so the CLI's `harbor instructions give|move` writes the same).
 * The bodies and answers are the
 * contract mirror's: `ItemCreateBody`, `ItemMoveBody`, `ItemBulkBody`,
 * `ItemWriteResponse`.
 *
 * Every write runs the way a rule's edit already does (`saveItemText`):
 *
 * 1. The server makes Harbor's own side of it and answers the file changes,
 *    with an `editId` when there are any (`historyId` when there are none).
 * 2. The Harbor app shows the diff and writes the files.
 * 3. `POST /items/edits/:editId/applied` says how that went: on ok the change
 *    lands in History with its Undo; when the app could not write, Harbor
 *    takes its own side back, so the two never part.
 */
import { useCallback, useRef } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import api from "@/lib/api/axios";
import {
  type EditAppliedResponse,
  ITEM_BULK_MAX,
  type ItemBulkBody,
  type ItemCreateBody,
  type ItemMoveBody,
  type ItemRelocateBody,
  type ItemRelocateResponse,
  type ItemTarget,
  type ItemWriteResponse,
  type KnowledgeItemView,
  type RelocateTo,
  type SkillCreateBody,
  type SkillEditBody,
  type SkillMoveBody,
  type SkillRemoveBody,
  type SkillSettingBody,
} from "@/lib/api/knowledge-contract";
import { KM_NAMES } from "@/lib/constants/km-names";

import { askApp, CancelledError, DecisionError, kmKeys, reportOf } from "./api";
import { harborBridge } from "./bridge";
import { needsApp } from "./model";

const BASE = "/knowledge/items";
const SKILLS = "/knowledge/skills";

/** One write the screen asks for. `items` are the rules it touches. */
export type ItemWrite =
  | { type: "add"; text: string; target: ItemTarget }
  | { type: "remove"; items: readonly KnowledgeItemView[] }
  | {
      type: "move";
      items: readonly KnowledgeItemView[];
      /** Where they go; `"own-project"` sends each to Harbor in its own project. */
      to: ItemTarget | "own-project";
    }
  /** A Claude Code skill on or off (its SKILL.md `path`); always the app's to write. */
  | { type: "skill"; path: string; on: boolean }
  /** A skill's SKILL.md, whole, with its new text (`PATCH /skills/file`). */
  | { type: "skill-edit"; path: string; text: string }
  /** A new Claude Code skill in its own folder (`POST /skills`). */
  | { type: "skill-new"; skill: SkillCreateBody }
  /** A skill's whole folder taken away (`POST /skills/remove`); Undo brings it back. */
  | { type: "skill-remove"; path: string }
  /** A skill's whole folder to Everywhere (null) or a project (`POST /skills/move`). */
  | { type: "skill-move"; path: string; repoId: string | null }
  /**
   * Give or move rules (`POST /items/relocate`): the server picks the file an
   * agent reads and drops second copies. `widen` confirms a folder's rule
   * may reach its whole project; without it the server may ask first
   * (`WidenError`).
   */
  | {
      type: "relocate";
      items: readonly KnowledgeItemView[];
      to: RelocateTo;
      widen?: boolean;
    }
  /** Several writes as one: Undo takes them all back. */
  | { type: "many"; writes: readonly ItemWrite[] };

export interface ItemWriteOutcome {
  /** One per request, oldest first; Undo takes them back newest first. */
  historyIds: string[];
  /** The Harbor app wrote files, so Undo needs the app too. */
  wroteFiles: boolean;
  /** Where a give or move put the rules, as the server decided. */
  placed: ItemTarget[];
  /** What a give or move did, in the server's words; absent for other writes. */
  summary?: string;
}

/**
 * A folder's rule would reach its whole project. Nothing was written: ask,
 * then send the same write with `widen: true`.
 */
export class WidenError extends DecisionError {
  constructor(
    readonly folders: readonly string[],
    message: string,
  ) {
    super(message);
    this.name = "WidenError";
  }
}

export const NEEDS_APP =
  "Changing files needs the Harbor desktop app. Open it to do this.";

/** The app wrote the files, but Harbor's side had expired: changed, not in History. */
export const EXPIRED = `The files changed, but Harbor's side of this change expired before the Harbor app finished, so it is not in ${KM_NAMES.history} and has no Undo. Harbor is reading the files again.`;

/** Harbor's side expired and the app did not write either: nothing changed. */
export const EXPIRED_UNWRITTEN =
  "Harbor's side of this change expired, and the Harbor app did not write the files, so nothing changed. Try again.";

export const FILE_CHANGED =
  "That file changed since Harbor last read it, so nothing was written. Harbor is reading it again; try once more in a moment.";

/** A note an agent wrote itself: a give copies it, and its file stays. */
const isNote = (item: KnowledgeItemView): boolean =>
  item.source.kind === "claude-memory" || item.source.kind === "codex-memory";

/** Whether a write can touch a file, so it needs the Harbor app before it starts. */
export function writeNeedsApp(write: ItemWrite): boolean {
  const inFile = (item: KnowledgeItemView): boolean =>
    item.source.kind !== "harbor";
  switch (write.type) {
    case "add":
      return write.target.kind === "file";
    case "remove":
      return write.items.some(inFile);
    case "move":
      return (
        write.items.some(inFile) ||
        (write.to !== "own-project" && write.to.kind === "file")
      );
    case "relocate":
      // A give always writes the rules files the agents read.
      if (write.to.kind === "every-agent" || write.to.kind === "agent") {
        return true;
      }
      // Notes given to every agent are copied into Harbor; their files stay.
      if (write.to.kind === "own-project" && write.items.every(isNote)) {
        return false;
      }
      return write.items.some(inFile) || write.to.kind !== "harbor";
    case "skill":
    case "skill-edit":
    case "skill-new":
    case "skill-remove":
    case "skill-move":
      return true;
    case "many":
      return write.writes.some(writeNeedsApp);
  }
}

/** One request of a write, and how many rules it carries. */
interface Request {
  rules: number;
  send: () => Promise<{ data: ItemWriteResponse | ItemRelocateResponse }>;
  /**
   * The texts of file rules this request moves into Harbor. When the app
   * takes them out of their files but Harbor's side has expired, they are in
   * neither place, so the message must name them.
   */
  movedIn?: readonly string[];
}

/** The app took rules out of their files, but Harbor's side of the move expired. */
export function lostInMove(texts: readonly string[]): string {
  const [first] = texts;
  if (texts.length === 1 && first !== undefined) {
    return `"${clip(first)}" was taken out of its file, but Harbor's side of the move expired before the Harbor app finished, so it is not in Harbor either. Add it again here, or put the line back in the file.`;
  }
  return `${texts.length} rules were taken out of their files, but Harbor's side of the move expired before the Harbor app finished, so they are not in Harbor either. Add them again here, or put the lines back in the files.`;
}

function clip(text: string): string {
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/**
 * A write of several requests stopped partway: the first ones are done and in
 * History, so they keep their Undo. `message` is why the rest did not happen.
 */
export class PartialWriteError extends DecisionError {
  constructor(
    message: string,
    readonly outcome: ItemWriteOutcome,
    readonly done: number,
    readonly total: number,
  ) {
    super(message);
    this.name = "PartialWriteError";
  }
}

/** The server's own words for a refused request, when it gave some. */
function serverMessage(error: unknown): string | null {
  if (!isAxiosError(error)) return null;
  const data: unknown = error.response?.data;
  if (typeof data !== "object" || data === null) return null;
  const { message } = data as { message?: unknown };
  return typeof message === "string" && message.trim() ? message : null;
}

/** The requests one write takes, in order. */
export function requestsFor(write: ItemWrite): Request[] {
  switch (write.type) {
    case "many":
      return write.writes.flatMap(requestsFor);
    case "skill": {
      const body: SkillSettingBody = { path: write.path, on: write.on };
      return [
        {
          rules: 1,
          send: () =>
            api.post<ItemWriteResponse>("/knowledge/skills/setting", body),
        },
      ];
    }
    case "skill-edit": {
      const body: SkillEditBody = { path: write.path, text: write.text };
      return [
        {
          rules: 1,
          send: () => api.patch<ItemWriteResponse>(`${SKILLS}/file`, body),
        },
      ];
    }
    case "skill-new": {
      const body: SkillCreateBody = write.skill;
      return [
        { rules: 1, send: () => api.post<ItemWriteResponse>(SKILLS, body) },
      ];
    }
    case "skill-remove": {
      const body: SkillRemoveBody = { path: write.path };
      return [
        {
          rules: 1,
          send: () => api.post<ItemWriteResponse>(`${SKILLS}/remove`, body),
        },
      ];
    }
    case "skill-move": {
      const body: SkillMoveBody = { path: write.path, repoId: write.repoId };
      return [
        {
          rules: 1,
          send: () => api.post<ItemWriteResponse>(`${SKILLS}/move`, body),
        },
      ];
    }
    case "relocate": {
      const body: ItemRelocateBody = {
        ids: write.items.map((i) => i.id),
        to: write.to,
        ...(write.widen ? { widen: true } : {}),
      };
      const toHarbor =
        write.to.kind === "harbor" || write.to.kind === "own-project";
      return [
        {
          rules: write.items.length,
          movedIn: toHarbor
            ? write.items
                .filter((i) => i.source.kind !== "harbor")
                .map((i) => i.text)
            : [],
          send: () => api.post<ItemRelocateResponse>(`${BASE}/relocate`, body),
        },
      ];
    }
    case "add": {
      const body: ItemCreateBody = { text: write.text, target: write.target };
      return [
        { rules: 1, send: () => api.post<ItemWriteResponse>(BASE, body) },
      ];
    }
    case "remove": {
      const [only] = write.items;
      if (write.items.length === 1 && only) {
        return [
          {
            rules: 1,
            send: () =>
              api.delete<ItemWriteResponse>(
                `${BASE}/${encodeURIComponent(only.id)}`,
              ),
          },
        ];
      }
      return chunks(write.items.map((i) => i.id)).map((ids) => {
        const body: ItemBulkBody = { ids, action: "delete" };
        return {
          rules: ids.length,
          send: () => api.post<ItemWriteResponse>(`${BASE}/bulk`, body),
        };
      });
    }
    case "move": {
      // A bulk move has one `to`; "own-project" keeps each rule in its
      // project, so the rules go one project at a time and none is widened.
      const groups = new Map<
        string,
        { to: ItemTarget; items: KnowledgeItemView[] }
      >();
      for (const item of write.items) {
        const to: ItemTarget =
          write.to === "own-project"
            ? { kind: "harbor", repoId: item.repoId }
            : write.to;
        // Already there: the server refuses that move with a 400, and a lone
        // refusal would stop the rest, so it is skipped.
        if (isAt(item, to)) continue;
        const key = JSON.stringify(to);
        const group = groups.get(key) ?? { to, items: [] };
        group.items.push(item);
        groups.set(key, group);
      }
      const requests: Request[] = [];
      for (const { to, items } of groups.values()) {
        const movedInOf = (part: readonly KnowledgeItemView[]): string[] =>
          to.kind === "harbor"
            ? part.filter((i) => i.source.kind !== "harbor").map((i) => i.text)
            : [];
        const [only] = items;
        if (items.length === 1 && only) {
          const body: ItemMoveBody = { to };
          requests.push({
            rules: 1,
            movedIn: movedInOf(items),
            send: () =>
              api.post<ItemWriteResponse>(
                `${BASE}/${encodeURIComponent(only.id)}/move`,
                body,
              ),
          });
          continue;
        }
        for (const part of chunks(items)) {
          const movedIn = movedInOf(part);
          const body: ItemBulkBody = {
            ids: part.map((i) => i.id),
            action: "move",
            to,
          };
          requests.push({
            rules: part.length,
            movedIn,
            send: () => api.post<ItemWriteResponse>(`${BASE}/bulk`, body),
          });
        }
      }
      return requests;
    }
  }
}

function chunks<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < list.length; at += ITEM_BULK_MAX) {
    out.push(list.slice(at, at + ITEM_BULK_MAX));
  }
  return out;
}

/** Whether the rule already is where `to` points (the server's `isAt`). */
function isAt(item: KnowledgeItemView, to: ItemTarget): boolean {
  return to.kind === "harbor"
    ? item.source.kind === "harbor" && item.repoId === to.repoId
    : item.source.path === to.path;
}

/**
 * Run one write end to end. A write that touches a file is refused before the
 * server is asked when the Harbor app is absent, so Harbor's side never moves
 * without the files.
 */
export async function writeItems(write: ItemWrite): Promise<ItemWriteOutcome> {
  const bridge = harborBridge();
  if (writeNeedsApp(write) && !bridge) throw new DecisionError(NEEDS_APP);
  const outcome: ItemWriteOutcome = {
    historyIds: [],
    wroteFiles: false,
    placed: [],
  };
  const requests = requestsFor(write);
  const total = requests.reduce((sum, r) => sum + r.rules, 0);
  let done = 0;
  for (const request of requests) {
    try {
      const result = await runOne(request, bridge);
      if (result.historyId) outcome.historyIds.push(result.historyId);
      outcome.wroteFiles ||= result.wroteFiles;
      outcome.placed.push(...result.placed);
      if (result.summary !== "") outcome.summary = result.summary;
      done += request.rules;
    } catch (error) {
      if (done === 0) throw error;
      // The earlier requests are done and in History: keep their Undo.
      const why =
        error instanceof Error && error.message
          ? error.message
          : "Harbor did not answer";
      throw new PartialWriteError(why, outcome, done, total);
    }
  }
  return outcome;
}

async function runOne(
  request: Request,
  bridge: ReturnType<typeof harborBridge>,
): Promise<{
  historyId: string | null;
  wroteFiles: boolean;
  placed: ItemTarget[];
  summary: string;
}> {
  let answer: ItemWriteResponse | ItemRelocateResponse;
  try {
    answer = (await request.send()).data;
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 409) {
      // A 409 has several causes (a changed file, a change still waiting
      // for the app, a file Harbor has no text of): the server says which.
      // Reading again never hurts.
      readAgain(bridge);
      throw new DecisionError(serverMessage(error) ?? FILE_CHANGED);
    }
    throw error;
  }
  const placed = "placed" in answer ? answer.placed : [];
  const summary = "summary" in answer ? answer.summary : "";
  if ("widen" in answer && answer.widen) {
    throw new WidenError(answer.widen.folders, answer.widen.message);
  }
  if (answer.editId === null) {
    return { historyId: answer.historyId, wroteFiles: false, placed, summary };
  }
  // The one way to this Mac: the app writes, then /applied always hears
  // how it went, so a refusal, a closed app or a throw takes Harbor's side back.
  const files = answer.changes.filter(needsApp);
  const body = await askApp(files);
  let applied: EditAppliedResponse;
  try {
    applied = (
      await api.post<EditAppliedResponse>(
        `${BASE}/edits/${encodeURIComponent(answer.editId)}/applied`,
        reportOf(body),
      )
    ).data;
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 404) {
      // The change waited too long (a diff left open): Harbor took its side
      // back before the app answered, so whatever the app wrote stands alone.
      // Rules moved from a file into Harbor are then in neither place, so
      // they are named.
      readAgain(bridge);
      if (!body.ok) {
        throw body.cancelled
          ? new CancelledError()
          : new DecisionError(EXPIRED_UNWRITTEN);
      }
      const lost = request.movedIn ?? [];
      throw new DecisionError(lost.length > 0 ? lostInMove(lost) : EXPIRED);
    }
    throw error;
  }
  if (body.cancelled) throw new CancelledError();
  if (!body.ok) {
    throw new DecisionError(
      `The files were not changed: ${(body.error ?? "the Harbor app said no").replace(/\.+$/, "")}. Your rules are as they were; try again.`,
    );
  }
  return {
    historyId: applied.historyId,
    wroteFiles: files.length > 0,
    placed,
    summary,
  };
}

function readAgain(bridge: ReturnType<typeof harborBridge>): void {
  void bridge?.scanNow().catch((scanError: unknown) => {
    console.error("[km] reading the files again failed:", scanError);
  });
}

/**
 * `writeItems` as a mutation; every km read refetches after it, done or not.
 * One at a time: a second write while one is in flight (a double click, a
 * held key) is dropped, since `isPending` only arrives a render later.
 */
export function useWriteItems() {
  const client = useQueryClient();
  const busy = useRef(false);
  const mutation = useMutation({
    mutationFn: writeItems,
    onSettled: () => {
      busy.current = false;
      void client.invalidateQueries({ queryKey: kmKeys.all });
    },
  });
  const { mutate: run } = mutation;
  const mutate = useCallback<typeof run>(
    (variables, options) => {
      if (busy.current) return;
      busy.current = true;
      run(variables, options);
    },
    [run],
  );
  return { ...mutation, mutate };
}
