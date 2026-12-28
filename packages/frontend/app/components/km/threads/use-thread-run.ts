/**
 * One answer from the agent, live: the words you sent show at once, then the
 * agent's reply streams in as the desktop app reads it from the agent
 * (`harbor:thread-event`), with each tool it used. When it is done the page
 * reads the whole chat again, so the live copy gives way to the real one.
 *
 * While the agent answers, what you send waits in the chat's queue ("Up
 * next"). When the answer ends well the first one in line goes by itself, on
 * the mode and model it was written with; when it ends badly (an error, or
 * you stopped it) the queue waits for you to resume. Runs and queues live
 * here, outside any view, so they carry on while another chat is open.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";

import { accountForSend } from "./agent-accounts";
import { quietCommand } from "./agent-builtins";
import { onApprovalEvent } from "./approvals-store";
import { type DraftImage, dropImages, imageBytes } from "./attachments";
import {
  BUSY_ELSEWHERE,
  BUSY_ELSEWHERE_PAUSE,
  busyElsewhere,
} from "./busy-elsewhere";
import { notePlan, refreshPlan } from "./live-plan";
import {
  type AgentThread,
  agentName,
  type HarborSave,
  type HarborSaveResult,
  LIVE_STEER_AGENTS,
  type RunEffort,
  type RunLimit,
  type RunMode,
  threadsBridge,
  type ThreadRunEvent,
  type RunningThread,
  type ThreadRunning,
  type ThreadSteerReply,
} from "./model";
import { clearPlan, planOf, setPlan } from "./plans";
import { noticeRunEnd } from "./run-notice";
import { RETIRE_ANYWAY_MS } from "./run-retire";
import { resetSentChats } from "./sent-chats";

/** A save the agent asked Harbor for in this answer, and Harbor's answer once it came. */
export interface LiveSave extends HarborSave {
  /** Absent until Harbor answers (or for an agent whose tool results the app cannot read). */
  readonly answer?: HarborSaveResult;
}

/** One piece of a live answer, in the order it came. */
export type LivePart =
  /**
   * Words. `growing` is the key of words the agent is still writing
   * (`text-delta`); the finished words take their place and drop the key.
   */
  | { kind: "text"; text: string; growing?: string }
  | { kind: "tool"; name: string; detail: string; saved?: LiveSave }
  /** Your words, sent with "Send now" while the agent worked: it reads them after its current step. */
  | { kind: "said"; text: string; at: string };

export interface LiveRun {
  /** What you sent. */
  prompt: string;
  /** Thumbnails of the images you sent with it (object URLs). */
  images?: string[];
  sentAt: string;
  parts: LivePart[];
  /** Still answering. */
  running: boolean;
  /** Why it stopped short, in the app's words; null when it finished. */
  error: string | null;
  /**
   * The agent never got the message: the chat is running in another window
   * (`busy-elsewhere.ts`). The card keeps the words, with "Continue in a copy"
   * and "Try again", and no sent bubble shows.
   */
  unsent?: boolean;
  /**
   * The answer that ended just before this one in the same chat (a queued
   * message went next): it stays on the page until the chat as read holds it,
   * or it vanished for the seconds the read took.
   */
  previous?: LiveRun;
  /** What the agent got, when more than `prompt` (a fork's carried chat, a steer's note). */
  sentText?: string;
  /**
   * "Send now and steer": `restarted` when the answer was stopped and this went
   * as a new turn with a note saying so; `after-finish` when the answer had
   * already ended, so it went as the next turn and no note was needed.
   */
  steer?: "restarted" | "after-finish";
  /**
   * A command about the chat itself (`/compact`): the chat shows one quiet
   * line in these words, not your message, and keeps it after the chat is
   * read again, since the agent files the command where the chat never shows.
   */
  quiet?: { doing: string; done: string };
  /**
   * When the agent last printed anything for this answer, shown or not
   * (epoch ms), for the "may be stuck" line (`stall.ts`). Absent: the send.
   */
  heardAt?: number;
  /** Claude Code is compacting the chat, until it next prints something the run reads. */
  compacting?: boolean;
  /** It ended because the agent's usage ran out: the chat can move to the next agent (`limit-relay.ts`). */
  limit?: RunLimit;
  /** The model it was sent with; null for the agent's own default. */
  model?: string | null;
  /**
   * A turn the agent took by itself after its answer ended (a background command
   * it started finished): no message of yours above it, one line saying so.
   */
  own?: boolean;
}

/** Whether a part is the growing words named by one of `keys`. */
function growingIn(part: LivePart, keys: readonly string[]): boolean {
  return (
    part.kind === "text" &&
    part.growing !== undefined &&
    keys.includes(part.growing)
  );
}

/**
 * Text chunks run together into one part; a tool starts a new one. Words the
 * agent is still writing grow in a part of their own, in place, and the
 * finished words take that same place, so nothing moves or shows twice.
 */
export function addEvent(
  parts: readonly LivePart[],
  event: ThreadRunEvent,
): LivePart[] {
  if (event.kind === "text-delta") {
    const at = parts.findIndex((part) => growingIn(part, [event.key]));
    const part = parts[at];
    if (part?.kind === "text") {
      const next = [...parts];
      next[at] = { ...part, text: part.text + event.text };
      return next;
    }
    if (event.text === "") return [...parts];
    return [...parts, { kind: "text", text: event.text, growing: event.key }];
  }
  if (event.kind === "text") {
    const keys = event.replaces ?? [];
    const first = parts.findIndex((part) => growingIn(part, keys));
    if (first >= 0) {
      return parts.flatMap((part, index): LivePart[] => {
        if (index === first) {
          return event.text === "" ? [] : [{ kind: "text", text: event.text }];
        }
        return growingIn(part, keys) ? [] : [part];
      });
    }
    if (event.text === "") return [...parts];
    const last = parts[parts.length - 1];
    if (last?.kind === "text" && last.growing === undefined) {
      return [
        ...parts.slice(0, -1),
        { kind: "text", text: last.text + event.text },
      ];
    }
    return [...parts, { kind: "text", text: event.text }];
  }
  if (event.kind === "tool") {
    return [
      ...parts,
      {
        kind: "tool",
        name: event.name,
        detail: event.detail,
        ...(event.saved ? { saved: event.saved } : {}),
      },
    ];
  }
  if (event.kind === "harbor-saved") {
    // Harbor's answer goes on the save it answers.
    const answer: HarborSaveResult = { ref: event.ref, live: event.live };
    return parts.map((part) =>
      part.kind === "tool" && part.saved && part.saved.call === event.call
        ? { ...part, saved: { ...part.saved, answer } }
        : part,
    );
  }
  // "done" and "session" add nothing to read.
  return [...parts];
}

/** Where the words go: a chat that exists, or a new one (a fresh UUID as its id). */
export interface RunTarget {
  id: string;
  vendor: string;
  cwd: string | null;
  newChat: boolean;
}

/** A thread from the list, as a place to write. */
export function targetOf(thread: AgentThread | null): RunTarget | null {
  if (!thread) return null;
  return {
    id: thread.id,
    vendor: thread.vendor,
    cwd: thread.cwd,
    newChat: false,
  };
}

/** A message waiting for the agent to finish. */
export interface QueuedMessage {
  id: string;
  text: string;
  images: DraftImage[];
  mode: RunMode;
  model: string | null;
  effort?: RunEffort | null;
  /** Sent by "Send now and steer": it goes with a note when the answer was cut short. */
  steer?: boolean;
  /** What the agent gets instead of `text` ("Stop and retry" of a fork's or a switch's first message). */
  agentText?: string;
}

/**
 * The line before a steered message when the answer was stopped for it. The
 * agent's CLI is run once per turn, so a steer is a stop and a new turn,
 * never a message slipped into the running one; the note says so.
 */
export const STEER_NOTE =
  "(Harbor stopped your previous answer before it finished so I could send this. Carry on with this in mind.)";

/**
 * Your words of a message Harbor sent with `STEER_NOTE` before them, as the
 * chat reads it back; null for any other message. The note is for the agent:
 * drawn in your bubble, it grew a paragraph you never wrote.
 */
export function steeredWords(text: string): string | null {
  return text.startsWith(STEER_NOTE)
    ? text.slice(STEER_NOTE.length).trimStart()
    : null;
}

/** A chat's queue as the box shows it, with what it can do. */
export interface QueueView {
  items: readonly QueuedMessage[];
  /** Why the queue waits for you, or null while it flows. */
  paused: string | null;
  remove: (id: string) => void;
  /** Put a message at `index` in the line. */
  move: (id: string, index: number) => void;
  edit: (id: string, text: string) => void;
  /** Hold a message while it is open for editing; null lets it go. */
  hold?: (id: string | null) => void;
  /** Stop the agent (when it runs) and send this one now. */
  sendNow: (id: string) => void;
  resume: () => void;
}

/**
 * Every live answer on the page, by chat. Opening another chat must not stop
 * an agent mid-answer (that would throw away paid work), so a run outlives the
 * view: its words keep arriving here, and the list marks the chat as running.
 */
interface Slot {
  run: LiveRun;
  runId: string | null;
  sessionId: string | null;
  newChat: boolean;
  onDone: RunDone;
  /** The queued message to send the moment this run has stopped. */
  sendNow: string | null;
  /** The agent, for the notification when it ends. */
  vendor: string;
  /** The mode it runs in: a plan-mode answer that ends well leaves a plan card. */
  mode: RunMode;
  /** The plan the agent handed over through its own tool, when it did. */
  toolPlan: string | null;
  /** Where it runs: a new chat in a worktree runs in another folder than the box's. */
  target: RunTarget;
  /** What was sent, for "Stop and retry". */
  model: string | null;
  effort: RunEffort | null;
  images: readonly DraftImage[];
  /** Saves this run made being tied to the chat (`linkSaves`): the chat is read again once they land. */
  links?: Promise<unknown>[];
  /**
   * Stop was asked before the app had the run (its id not back yet): the app
   * found nothing to stop then, so the page asks again once the run exists.
   */
  stopAsked?: boolean;
}

interface Queue {
  items: QueuedMessage[];
  paused: string | null;
  /** Where the queue sends: the chat it was written in. */
  target: RunTarget;
  /** The next send is waiting for the last answer to settle on the page. */
  next: ReturnType<typeof setTimeout> | null;
  /** The message open for editing in the line: it is not sent until you are done. */
  editing?: string | null;
  /** Its turn came while it was open: it goes once you are done with it. */
  heldByEdit?: boolean;
}

/**
 * How long a finished answer stays on the page before the next queued
 * message replaces it, when the chat is not read again sooner.
 */
export const HANDOVER_MS = 2500;

const slots = new Map<string, Slot>();
const queues = new Map<string, Queue>();
/**
 * New chats sent under a draft id whose agent has not started them yet: no
 * `session` line and no answer so far. A send to one from its row in the list
 * (`targetOf` makes it an existing chat) went as "resume <draft id>", and an
 * agent that names its own chats said it had none ("trajectory not found" from
 * Antigravity); it goes as a new chat again instead (`startRun`).
 */
const unstarted = new Set<string>();
/**
 * What a chat's view hears when an answer ends: the chat it lives on (a new
 * chat's own id once the agent said it), and the id the answer was sent to (a
 * New chat page's draft id, or the chat's). Flows waiting on one answer (a
 * switch, a handoff) match it by `sentFrom`: taken from whichever answer ended
 * first, another chat's end linked them to the wrong chat.
 */
export type RunDone = (sessionId: string | null, sentFrom: string) => void;

/** The newest `onDone` each chat's view gave, for the runs its queue starts. */
const doneFor = new Map<string, RunDone>();
const watchers = new Set<() => void>();
let version = 0;
let unlisten: (() => void) | null = null;
let nextQueued = 0;
/**
 * The runs that ended, by id. A message sent right after one (Send now) has no
 * run id until the app answers, and an event of the ended run arriving then
 * was taken as the new run's: it ended it on the page while the agent worked on.
 * By chat and run (`endedKey`): a new chat's first answer is said under its
 * draft id and under the agent's own id (a page open there), and its end under
 * one id must not swallow its end under the other.
 */
const endedRuns = new Set<string>();

function endedKey(event: ThreadRunEvent): string {
  return `${event.threadId}\n${event.runId}`;
}

/**
 * Ties a learning the agent saved to the chat it was saved in. Harbor's MCP server
 * files a save under its own connection's id, never the chat's, so without this the
 * chat finds it again only if the agent's session hook reports it. The run saw both
 * ids, so the page says so itself. Null where Harbor cannot be asked.
 */
export type SaveLinker = (chatId: string, ref: string) => Promise<unknown>;
let saveLinker: SaveLinker | null = null;

/** Set (or clear, with null) how the page ties a run's saves to its chat. */
export function linkSaves(link: SaveLinker | null): void {
  saveLinker = link;
}

/** Cancels the redraw `changedSoon` asked for, while one waits. */
let cancelSoon: (() => void) | null = null;

/**
 * The longest growing words wait for a redraw when no frame comes (a window
 * in the background gets none), in ms.
 */
export const SOON_MAX_MS = 250;

function changed(): void {
  cancelSoon?.();
  cancelSoon = null;
  version += 1;
  for (const watcher of watchers) watcher();
}

/**
 * A redraw on the next frame, for words as they are written: an agent may
 * send dozens of chunks a second, and the page draws them at most once a
 * frame, so a long answer streams smoothly. Anything else redraws at once
 * (`changed`), taking any waiting words with it.
 */
function changedSoon(): void {
  if (cancelSoon !== null) return;
  const run = (): void => {
    cancelSoon = null;
    changed();
  };
  const timer = setTimeout(run, SOON_MAX_MS);
  const frame =
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(run)
      : null;
  cancelSoon = () => {
    clearTimeout(timer);
    if (frame !== null) cancelAnimationFrame(frame);
  };
}

function revokeUrls(urls: readonly string[]): void {
  if (typeof URL.revokeObjectURL !== "function") return;
  for (const url of urls) if (url) URL.revokeObjectURL(url);
}

/** Forget a chat's live answer, and its thumbnails. */
/**
 * The page opened a new chat's thread: the draft id its first answer also
 * stayed under goes. The answer itself lives on under the chat's own id.
 * Claude Code, Copilot and Gemini CLI take the draft id as the chat's own, so
 * there is no draft to forget: forgotten, it dropped the answer a "Send now"
 * had started there meanwhile, which then ran on unseen.
 */
export function forgetDraft(draftId: string, chatId: string): void {
  if (draftId === chatId) return;
  const slot = slots.get(draftId);
  if (!slot || slot.newChat) return;
  slots.delete(draftId);
  changed();
}

function dropSlot(threadId: string): void {
  const slot = slots.get(threadId);
  if (!slot) return;
  slots.delete(threadId);
  revokeUrls(slot.run.images ?? []);
  revokeUrls(slot.run.previous?.images ?? []);
}

/** A finished answer kept under the next one, without what it kept itself. */
function asPrevious(run: LiveRun): LiveRun {
  const kept = { ...run };
  delete kept.previous;
  return kept;
}

/** The line over a paused queue: what happened, in plain words. */
function pauseLine(error: string, vendor: string): string {
  if (error === "Stopped.") return `You stopped ${agentName(vendor)}.`;
  if (error === BUSY_ELSEWHERE) return BUSY_ELSEWHERE_PAUSE;
  return `${agentName(vendor)} stopped with an error.`;
}

/** A failure as the run keeps it: a chat busy in another window in plain words, marked unsent. */
function failedRun(run: LiveRun, error: string): LiveRun {
  return busyElsewhere(error)
    ? { ...run, running: false, error: BUSY_ELSEWHERE, unsent: true }
    : { ...run, running: false, error };
}

function pauseAfterFailure(
  threadId: string,
  error: string,
  vendor: string,
): void {
  const queue = queues.get(threadId);
  if (!queue || queue.items.length === 0) return;
  if (queue.next) clearTimeout(queue.next);
  queue.next = null;
  queue.paused = pauseLine(error, vendor);
  changed();
}

/**
 * Where a message from a New chat page goes: once the first answer made the
 * chat, to that chat. The page opens it only after the list has it, a few
 * seconds on; a message sent meanwhile went as another new chat (Codex, Cursor,
 * OpenCode), or to a new session under an id Claude Code had taken already.
 */
function chatOf(target: RunTarget): RunTarget {
  if (!target.newChat) return target;
  const slot = slots.get(target.id);
  if (!slot || slot.newChat || !slot.sessionId) return target;
  return { ...slot.target, id: slot.sessionId, newChat: false };
}

/**
 * Send words (and images) to the chat: the bubble shows at once, the images
 * are kept by the desktop app, then the agent starts. False when nothing
 * could start at all (no bridge, no folder, or a run already going).
 */
async function startRun(
  asked: RunTarget,
  text: string,
  images: readonly DraftImage[],
  mode: RunMode,
  model: string | null,
  onDone: RunDone,
  effort: RunEffort | null = null,
  extra: {
    /** What the agent gets instead of `text` (the bubble still shows `text`). */
    agentText?: string;
    steer?: LiveRun["steer"];
    /** Run in this folder instead of the target's (a new worktree). */
    cwd?: string;
    /** False: the person switched off a new chat's "Where you left off" card. */
    leftOff?: boolean;
    /** The chats that card left out, so the agent gets what it showed. */
    leftOffExclude?: readonly string[];
    /** A new Claude Code chat that starts as a copy of this one. */
    forkOf?: string;
  } = {},
): Promise<boolean> {
  const target: RunTarget =
    !asked.newChat && unstarted.has(asked.id)
      ? { ...asked, newChat: true }
      : asked;
  const bridge = threadsBridge();
  const cwd = extra.cwd ?? target.cwd;
  if (!cwd || !bridge?.sendToThread) return false;
  if (slots.get(target.id)?.run.running) return false;
  // An answer that ended well stays shown under the next one until the chat as
  // read holds it (`previous`); anything else goes, as before.
  const before = slots.get(target.id)?.run ?? null;
  // Only one that just ended: past the time a read takes, the chat holds it.
  const previous =
    before !== null &&
    before.error === null &&
    before.unsent !== true &&
    Date.now() - (before.heardAt ?? Date.parse(before.sentAt)) <
      RETIRE_ANYWAY_MS
      ? before
      : null;
  if (previous) {
    slots.delete(target.id);
    revokeUrls(previous.previous?.images ?? []);
  } else {
    dropSlot(target.id);
  }
  // A new message answers the plan card, whatever it says.
  clearPlan(target.id);
  const quiet = quietCommand(target.vendor, text);
  const slot: Slot = {
    run: {
      prompt: text,
      // The thumbnails move to the bubble and are let go with it.
      images: images.map((image) => image.url),
      sentAt: new Date().toISOString(),
      parts: [],
      running: true,
      error: null,
      heardAt: Date.now(),
      model,
      ...(previous ? { previous: asPrevious(previous) } : {}),
      ...(extra.agentText !== undefined ? { sentText: extra.agentText } : {}),
      ...(extra.steer ? { steer: extra.steer } : {}),
      // The agent gets these words as they are, so a quiet command runs as one.
      ...(quiet && extra.agentText === undefined && images.length === 0
        ? { quiet }
        : {}),
    },
    runId: null,
    sessionId: target.newChat ? null : target.id,
    newChat: target.newChat,
    onDone,
    sendNow: null,
    vendor: target.vendor,
    mode,
    toolPlan: null,
    target: { ...target, cwd },
    model,
    effort,
    images: [...images],
  };
  slots.set(target.id, slot);
  if (target.newChat) unstarted.add(target.id);
  changed();
  const fail = (error: string): true => {
    slot.run = failedRun(slot.run, error);
    changed();
    pauseAfterFailure(target.id, slot.run.error ?? error, target.vendor);
    return true;
  };

  let paths: string[] = [];
  if (images.length > 0) {
    if (!bridge.attachToThread) {
      return fail(
        "Restart Harbor to send images: this window is older than them.",
      );
    }
    try {
      const kept = await bridge.attachToThread(await imageBytes(images));
      if (!kept.ok) return fail(kept.error);
      paths = kept.paths;
    } catch (err) {
      return fail(
        err instanceof Error ? err.message : "Harbor could not keep the image.",
      );
    }
    if (slots.get(target.id) !== slot) return true;
  }
  const reply = await bridge.sendToThread({
    id: target.id,
    vendor: target.vendor,
    cwd,
    text: extra.agentText ?? text,
    mode,
    model,
    newChat: target.newChat,
    ...(paths.length > 0 ? { images: paths } : {}),
    ...(effort ? { effort } : {}),
    ...(extra.leftOff === false && target.newChat ? { leftOff: false } : {}),
    ...(extra.leftOff !== false &&
    target.newChat &&
    (extra.leftOffExclude?.length ?? 0) > 0
      ? { leftOffExclude: [...(extra.leftOffExclude ?? [])] }
      : {}),
    ...(extra.forkOf !== undefined && target.newChat
      ? { forkOf: extra.forkOf }
      : {}),
    // The chat's account, read now: a relay that just switched it runs on the new one.
    ...accountForSend(target.id, target.vendor),
  });
  if (slots.get(target.id) !== slot) return true;
  if (
    !reply.ok &&
    stillAnswering(reply.error) &&
    threadsBridge()?.threadRunning
  ) {
    // The agent is still answering an earlier message (a page that lost its run): this
    // one waits first in line, the running answer shows, and the line goes when it ends.
    slots.delete(target.id);
    nextQueued += 1;
    const queue: Queue = queues.get(target.id) ?? {
      items: [],
      paused: null,
      target: slot.target,
      next: null,
    };
    queue.items = [
      {
        id: `queued-${nextQueued}`,
        text,
        images: [...images],
        mode,
        model,
        effort,
        ...(extra.agentText !== undefined
          ? { agentText: extra.agentText }
          : {}),
      },
      ...queue.items,
    ];
    queues.set(target.id, queue);
    changed();
    // The answer ended meanwhile: the line goes now. The words are taken
    // already, so the send does not wait for the app to say.
    void rejoinRun(slot.target, onDone).then((found) => {
      if (!found) flush(target.id);
    });
    return true;
  }
  if (!reply.ok) return fail(reply.error);
  // The run may have finished before its id came back.
  if (slot.run.running) {
    slot.runId = reply.runId;
    if (slot.stopAsked) void bridge.stopThread?.(target.id);
  }
  return true;
}

/**
 * The live slot for `threadId`: directly under `threadId`, or the running new-chat
 * draft slot whose agent already named it `threadId` (Codex, Cursor, OpenCode,
 * Antigravity). Opening that chat from the list under its real id while its first
 * answer still streams reuses this single slot rather than spawning a duplicate via
 * `rejoinRun`.
 */
function slotFor(threadId: string): { key: string; slot: Slot } | null {
  const direct = slots.get(threadId);
  if (direct) return { key: threadId, slot: direct };
  for (const [key, slot] of slots) {
    if (slot.sessionId === threadId) return { key, slot };
  }
  return null;
}

/**
 * Stop the answer running in a chat. Before the app has the run (it answers a
 * send only after keeping the folder's state) a stop finds nothing there, so
 * it is asked again the moment the run's id comes back (`startRun`).
 */
function stopThreadRun(threadId: string): void {
  const found = slotFor(threadId);
  if (found?.slot.run.running && found.slot.runId === null) {
    found.slot.stopAsked = true;
  }
  void threadsBridge()?.stopThread?.(found?.key ?? threadId);
}

/** The app turned a send away because the agent still answers in that chat (thread-runs.ts `stillAnswering`). */
export function stillAnswering(error: string): boolean {
  return / is still answering in this chat\.$/.test(error);
}

/**
 * The chats being asked for their running answer now, so one is asked once at
 * a time. A second ask waits for the first: a send that met "still answering"
 * while the chat's view was asking would otherwise find nothing and send again.
 */
const rejoining = new Map<string, Promise<boolean>>();

/**
 * Show the answer the app is running in this chat when the page does not
 * know it (the page reloaded, or its renderer crashed): it shows as if the
 * page had sent it, with Stop, the reply so far and its time, and when it
 * ends the chat is read again and the line goes, as after any answer. True
 * when a run was found.
 */
export function rejoinRun(
  target: RunTarget,
  onDone: RunDone,
): Promise<boolean> {
  const asking = rejoining.get(target.id);
  if (asking) return asking;
  const ask = threadsBridge()?.threadRunning;
  if (!ask || slotFor(target.id)?.slot.run.running)
    return Promise.resolve(false);
  const rejoined: Promise<boolean> = showRunning(target, onDone, ask).finally(
    () => {
      if (rejoining.get(target.id) === rejoined) rejoining.delete(target.id);
    },
  );
  rejoining.set(target.id, rejoined);
  return rejoined;
}

/**
 * Ask the app for every chat it runs an answer in, and show each one the page
 * does not (`rejoinRun`): the list then marks it running, and the chat shows it.
 */
export async function rejoinAllRuns(): Promise<void> {
  const list = threadsBridge()?.threadsRunning;
  if (!list) return;
  let running: readonly RunningThread[];
  try {
    running = await list();
  } catch {
    // An app from before it could list them: each chat still asks when opened.
    return;
  }
  await Promise.all(
    running
      .filter((each) => !slotFor(each.threadId)?.slot.run.running)
      .map((each) =>
        rejoinRun(
          {
            id: each.threadId,
            vendor: each.vendor,
            cwd: each.cwd,
            newChat: false,
          },
          () => undefined,
        ),
      ),
  );
}

async function showRunning(
  target: RunTarget,
  onDone: RunDone,
  ask: (threadId: string) => Promise<ThreadRunning | null>,
): Promise<boolean> {
  const threadId = target.id;
  let found: ThreadRunning | null;
  try {
    found = await ask(threadId);
  } catch {
    // An app from before a page could ask: nothing to show.
    found = null;
  }
  // Nothing runs, or the page started an answer itself meanwhile.
  if (!found || slotFor(threadId)?.slot.run.running) return false;
  dropSlot(threadId);
  const quiet = quietCommand(found.vendor, found.text);
  const slot: Slot = {
    run: {
      prompt: found.text,
      images: [],
      sentAt: found.startedAt,
      parts: [],
      running: true,
      error: null,
      heardAt: Date.now(),
      model: found.model,
      ...(quiet ? { quiet } : {}),
      ...(found.own ? { own: true } : {}),
    },
    runId: found.runId,
    sessionId: threadId,
    newChat: false,
    onDone: (sid, from) => (doneFor.get(threadId) ?? onDone)(sid, from),
    sendNow: null,
    vendor: found.vendor,
    mode: found.mode,
    toolPlan: null,
    target: { ...target, vendor: found.vendor },
    model: found.model,
    effort: found.effort,
    images: [],
  };
  slots.set(threadId, slot);
  // The events so far, as if they had come in now: the reply and any card waiting.
  for (const event of found.events) {
    onEvent(event);
    onApprovalEvent(event);
  }
  changed();
  return true;
}

/**
 * Take one message out of the line and send it. `interrupted`: the answer
 * was stopped for it ("Send now"), which a steered message tells the agent.
 */
function sendQueued(
  threadId: string,
  itemId: string,
  interrupted = false,
): void {
  const queue = queues.get(threadId);
  const item = queue?.items.find((each) => each.id === itemId);
  if (!queue || !item) return;
  if (queue.next) clearTimeout(queue.next);
  queue.next = null;
  queue.items = queue.items.filter((each) => each.id !== itemId);
  const target = queue.target;
  if (queue.items.length === 0) queues.delete(threadId);
  changed();
  void startRun(
    target,
    item.text,
    item.images,
    item.mode,
    item.model,
    (sid, from) => doneFor.get(target.id)?.(sid, from),
    item.effort ?? null,
    item.steer
      ? interrupted
        ? { agentText: `${STEER_NOTE}\n\n${item.text}`, steer: "restarted" }
        : { steer: "after-finish" }
      : item.agentText !== undefined
        ? { agentText: item.agentText }
        : {},
  ).then((started) => {
    if (started) return;
    // Nothing started at all: the words go back to the front of the line.
    const back = queues.get(threadId) ?? {
      items: [],
      paused: null,
      target,
      next: null,
    };
    back.items = [item, ...back.items];
    back.paused = `${agentName(target.vendor)} could not be reached from here.`;
    queues.set(threadId, back);
    changed();
  });
}

/** Send the first message in line, unless the line waits for you. */
function flush(threadId: string): void {
  const queue = queues.get(threadId);
  if (!queue) return;
  if (queue.next) clearTimeout(queue.next);
  queue.next = null;
  const first = queue.items[0];
  if (queue.paused !== null || !first) {
    changed();
    return;
  }
  // Sent while you edit it, it went with the words from before your edit.
  if (queue.editing === first.id) {
    queue.heldByEdit = true;
    changed();
    return;
  }
  sendQueued(threadId, first.id);
}

/**
 * Hold a waiting message while you edit it (`id`), or let it go (null): one
 * whose turn came meanwhile is sent then, with your words.
 */
export function holdQueued(threadId: string, id: string | null): void {
  const queue = queues.get(threadId);
  if (!queue) return;
  queue.editing = id;
  if (id !== null || !queue.heldByEdit) return;
  queue.heldByEdit = false;
  if (slots.get(threadId)?.run.running) return;
  flush(threadId);
}

/**
 * A new chat that worked is a real chat now, under the agent's own id: its
 * queue moves there and carries on in that chat. Answers where it is now.
 */
function moveQueue(fromId: string, sessionId: string | null): string {
  const queue = queues.get(fromId);
  if (!queue) return sessionId ?? fromId;
  if (!sessionId) {
    queue.paused = "Harbor could not find the new chat's id to send the rest.";
    return fromId;
  }
  queues.delete(fromId);
  queue.target = { ...queue.target, id: sessionId, newChat: false };
  // The chat may have a line of its own already (a Codex chat open from the
  // list under its own id): the New chat page's messages go first, as sent first.
  const there = queues.get(sessionId);
  if (there) {
    if (queue.next) clearTimeout(queue.next);
    there.items = [...queue.items, ...there.items];
    there.paused = there.paused ?? queue.paused;
    return sessionId;
  }
  queues.set(sessionId, queue);
  return sessionId;
}

function onEvent(event: ThreadRunEvent): void {
  // The plan belongs to the person, not the chat: kept even for a chat no longer shown.
  if (event.kind === "agent-plan") {
    notePlan(event.plan);
    return;
  }
  if (endedRuns.has(endedKey(event))) return;
  const slot = slots.get(event.threadId);
  if (!slot) {
    // An autonomous turn the agent took on its own (e.g. a background command
    // finished after `clear()` retired the finished slot): rejoin it so it streams live.
    if (event.kind !== "done") {
      void rejoinRun(
        { id: event.threadId, vendor: "", cwd: null, newChat: false },
        (sid, from) => doneFor.get(event.threadId)?.(sid, from),
      );
    }
    return;
  }
  // A run the page did not start, in a chat whose answer ended: the agent took a
  // turn by itself (a background command it started finished). Taken as the ended
  // answer's, it was lost; the page asks for it and shows it as it runs.
  if (!slot.run.running) {
    if (event.kind !== "done") void rejoinRun(slot.target, slot.onDone);
    return;
  }
  if (slot.runId !== null && event.runId !== slot.runId) return;
  // Anything from the agent says it is not stuck; only what shows redraws.
  slot.run = { ...slot.run, heardAt: Date.now() };
  if (event.kind === "alive") {
    changedSoon();
    return;
  }
  if (event.kind === "compacting") {
    slot.run = { ...slot.run, compacting: true };
    changed();
    return;
  }
  // Anything else read from it: the summary is written.
  if (slot.run.compacting) slot.run = { ...slot.run, compacting: false };
  if (event.kind === "session") {
    // The agent started the chat: from now on it is resumed under its id.
    unstarted.delete(slot.target.id);
    slot.sessionId = event.sessionId;
    // The list may show a new chat under the agent's id now (`useRunningThreads`).
    if (slot.newChat) changed();
    return;
  }
  if (event.kind === "plan") {
    // Shown by the plan card when the answer ends, not as words in the chat.
    slot.toolPlan = event.text;
    return;
  }
  if (event.kind !== "done") {
    slot.run = { ...slot.run, parts: addEvent(slot.run.parts, event) };
    if (event.kind === "harbor-saved" && event.ref && saveLinker) {
      // The chat's own id: a new chat's is the agent's, once it said it.
      const chatId = slot.newChat
        ? (slot.sessionId ?? event.threadId)
        : event.threadId;
      // A failed tie only means the chat may not find it after it is read again; the card stays meanwhile.
      const link = saveLinker(chatId, event.ref).catch(() => undefined);
      slot.links = [...(slot.links ?? []), link];
    }
    if (event.kind === "text-delta") changedSoon();
    else changed();
    return;
  }
  // An answer that ended well means the agent has the chat.
  if (event.ok) unstarted.delete(slot.target.id);
  slot.run = event.ok
    ? { ...slot.run, running: false, error: null }
    : {
        ...failedRun(
          slot.run,
          event.error ?? "The agent stopped without a reply.",
        ),
        ...(event.limit ? { limit: event.limit } : {}),
      };
  endedRuns.add(endedKey(event));
  // A page open on a new chat under the agent's own id (Codex, Cursor,
  // OpenCode) hears the run there too: that copy of the end is this end, and
  // taken again it ended the chat twice and set the line going twice.
  if (slot.sessionId && slot.sessionId !== event.threadId) {
    endedRuns.add(endedKey({ ...event, threadId: slot.sessionId }));
  }
  slot.runId = null;
  // The chat the page will know it by: a new one goes by the agent's id.
  const knownAs = slot.newChat
    ? (slot.sessionId ?? event.threadId)
    : event.threadId;
  // Antigravity's runs carry no limits: the app reads them again once one ended.
  if (slot.vendor === "antigravity") refreshPlan(slot.vendor);
  noticeRunEnd(knownAs, {
    vendor: slot.vendor,
    prompt: slot.run.prompt,
    error: slot.run.error,
  });
  // A plan-mode answer that ended with a plan leaves the plan card. A plan the
  // agent handed over counts even when its run then reports the hand-over refused.
  if (slot.mode === "plan" && (event.ok || slot.toolPlan !== null)) {
    const plan = planOf(slot.toolPlan, slot.run.parts);
    if (plan) setPlan(knownAs, { ...plan, vendor: slot.vendor });
  }
  let queueId = event.threadId;
  // A new chat that worked lives on as its own thread. Its answer stays on
  // screen under the draft id too, until the page has opened the thread
  // (`forgetDraft`): dropped here, the New chat page showed empty for the
  // moment the list took to learn of the chat, then the chat came back.
  if (slot.newChat && event.ok && slot.sessionId) {
    slot.newChat = false;
    slots.set(slot.sessionId, slot);
    queueId = moveQueue(event.threadId, slot.sessionId);
  } else if (slot.newChat && event.ok) {
    dropSlot(event.threadId);
    queueId = moveQueue(event.threadId, slot.sessionId);
  } else if (slot.newChat && slot.sessionId) {
    // One that failed still became the agent's chat, and the page opens it
    // there: the answer goes with it, so its error shows under your message.
    slots.delete(event.threadId);
    slot.newChat = false;
    slots.set(slot.sessionId, slot);
    queueId = moveQueue(event.threadId, slot.sessionId);
  }
  changed();
  // Codex's own Stop hook cannot send it back (`codex exec`), so the page asks
  // for the turn check and sends the one follow-up itself.
  if (event.ok && sendsBackFromPage(slot.vendor, slot.mode)) {
    void sendBackAfter(queueId, slot);
  }
  // The chat is read again once the saves it made are tied to it, so they show there.
  const links = slot.links ?? [];
  slot.links = [];
  if (links.length === 0) slot.onDone(slot.sessionId, slot.target.id);
  else {
    const sessionId = slot.sessionId;
    const sentFrom = slot.target.id;
    void Promise.allSettled(links).then(() => slot.onDone(sessionId, sentFrom));
  }

  const queue = queues.get(queueId);
  if (!queue || queue.items.length === 0) return;
  const chosen = slot.sendNow;
  slot.sendNow = null;
  // "Send now": the run was stopped for this one, unless you took it out of
  // the line meanwhile; then the rest waits as after any stop.
  if (chosen !== null && queue.items.some((each) => each.id === chosen)) {
    queue.paused = null;
    // Stopped for it, or the answer ended on its own first.
    sendQueued(queueId, chosen, !event.ok && slot.run.error === "Stopped.");
    return;
  }
  if (!event.ok) {
    pauseAfterFailure(queueId, slot.run.error ?? "", queue.target.vendor);
    return;
  }
  if (queue.paused !== null) return;
  // Let the finished answer settle into the chat first (`clear`), or wait a moment.
  if (queue.next) clearTimeout(queue.next);
  queue.next = setTimeout(() => flush(queueId), HANDOVER_MS);
  changed();
}

/**
 * The agents whose turn the page checks after it ends: Codex, run as `codex
 * exec`, whose Stop hook has no way to continue a turn. Claude Code, Cursor,
 * Copilot and Gemini CLI send it back from their own Stop hook. Plan mode
 * changes nothing, so there is nothing to check.
 */
export function sendsBackFromPage(vendor: string, mode: RunMode): boolean {
  return vendor === "codex" && mode !== "plan";
}

/**
 * Ask for the turn check of the chat that just finished, and when an armed
 * rule was broken, put the one follow-up at the front of its line: the bubble
 * says "Harbor sent it back: <rule>", the agent gets the rule, where it came
 * from and the call. The CLI's latch means one break goes back once, so the
 * follow-up's own turn cannot loop.
 */
async function sendBackAfter(queueId: string, slot: Slot): Promise<void> {
  const check = threadsBridge()?.checkTurn;
  const cwd = slot.target.cwd;
  if (!check || !cwd) return;
  let answer: Awaited<ReturnType<typeof check>>;
  try {
    answer = await check({ threadId: queueId, cwd });
  } catch {
    return;
  }
  if (!answer.ok || answer.followUp === null) return;
  nextQueued += 1;
  const queue: Queue = queues.get(queueId) ?? {
    items: [],
    paused: null,
    target: { ...slot.target, id: queueId, newChat: false },
    next: null,
  };
  queue.items = [
    {
      id: `queued-${nextQueued}`,
      text: answer.notice ?? "Harbor sent it back",
      images: [],
      mode: slot.mode,
      model: slot.model,
      effort: slot.effort,
      agentText: answer.followUp,
    },
    ...queue.items,
  ];
  queues.set(queueId, queue);
  changed();
  if (queue.paused !== null || slots.get(queueId)?.run.running) return;
  if (queue.next === null)
    queue.next = setTimeout(() => flush(queueId), HANDOVER_MS);
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  if (!unlisten) {
    const listen = threadsBridge()?.onThreadEvent;
    if (listen) unlisten = listen(onEvent);
  }
  return () => {
    watchers.delete(watcher);
  };
}

/** The chats with an answer coming in now. */
export function useRunningThreads(): ReadonlySet<string> {
  const seen = useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  // Chats the app runs an answer in that the page lost (a reload, the window
  // opened again) are listed as running too: asked now and whenever you come back.
  useEffect(() => {
    const ask = (): void => {
      void rejoinAllRuns();
    };
    const onVisible = (): void => {
      if (document.visibilityState === "visible") ask();
    };
    ask();
    window.addEventListener("focus", ask);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", ask);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return useMemo(() => {
    void seen;
    const running = new Set<string>();
    for (const [id, slot] of slots) {
      if (!slot.run.running) continue;
      running.add(id);
      // A new chat whose agent named it (Codex) is listed under that id while it answers.
      if (slot.newChat && slot.sessionId) running.add(slot.sessionId);
    }
    return running;
  }, [seen]);
}

/**
 * When each running chat's answer was sent, in ms, for the timer on its row.
 * A run picked up again after a reload keeps the time the app started it.
 */
export function useRunStarts(): ReadonlyMap<string, number> {
  const seen = useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  return useMemo(() => {
    void seen;
    const starts = new Map<string, number>();
    for (const [id, slot] of slots) {
      if (!slot.run.running) continue;
      const at = Date.parse(slot.run.sentAt);
      if (Number.isNaN(at)) continue;
      starts.set(id, at);
      if (slot.newChat && slot.sessionId) starts.set(slot.sessionId, at);
    }
    return starts;
  }, [seen]);
}

/**
 * The chat each new chat became, by the draft id its first message went out
 * under, from the moment its agent said its own id (Codex, Cursor, OpenCode,
 * Antigravity), not only once the answer ended. The list reads that chat while
 * it still answers: its stand-in row and a page open on the draft id go to it,
 * as `harbor thread` never knows the draft id. Kept until the draft is forgotten.
 */
export function useNewChatIds(): ReadonlyMap<string, string> {
  const seen = useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  return useMemo(() => {
    void seen;
    const ids = new Map<string, string>();
    for (const [id, slot] of slots) {
      if (slot.target.id !== id || !slot.sessionId) continue;
      if (slot.sessionId !== id) ids.set(id, slot.sessionId);
    }
    return ids;
  }, [seen]);
}

/** Forget every live answer and queue: for tests. */
export function resetRuns(): void {
  for (const queue of queues.values()) if (queue.next) clearTimeout(queue.next);
  slots.clear();
  queues.clear();
  unstarted.clear();
  doneFor.clear();
  endedRuns.clear();
  rejoining.clear();
  resetSentChats();
  unlisten?.();
  unlisten = null;
  // `changed` also lets go of a redraw that waits for a frame.
  changed();
}

/** Remove a message from a chat's line. */
export function removeQueued(threadId: string, id: string): void {
  const queue = queues.get(threadId);
  const item = queue?.items.find((each) => each.id === id);
  if (!queue || !item) return;
  dropImages(item.images);
  queue.items = queue.items.filter((each) => each !== item);
  if (queue.items.length === 0) {
    if (queue.next) clearTimeout(queue.next);
    queues.delete(threadId);
  }
  changed();
}

/** Move a message to `index` in a chat's line. */
export function moveQueued(threadId: string, id: string, index: number): void {
  const queue = queues.get(threadId);
  const item = queue?.items.find((each) => each.id === id);
  if (!queue || !item) return;
  const rest = queue.items.filter((each) => each !== item);
  const at = Math.max(0, Math.min(index, rest.length));
  queue.items = [...rest.slice(0, at), item, ...rest.slice(at)];
  changed();
}

/** Change a waiting message's words. Empty words and no image remove it. */
export function editQueued(threadId: string, id: string, text: string): void {
  const queue = queues.get(threadId);
  const item = queue?.items.find((each) => each.id === id);
  if (!queue || !item) return;
  if (text.trim() === "" && item.images.length === 0) {
    removeQueued(threadId, id);
    return;
  }
  queue.items = queue.items.map((each) =>
    each === item ? { ...each, text: text.trim() } : each,
  );
  changed();
}

/** Send one waiting message now, stopping the agent first when it runs. */
export function sendQueuedNow(threadId: string, id: string): void {
  const queue = queues.get(threadId);
  if (!queue?.items.some((each) => each.id === id)) return;
  queue.paused = null;
  const found = slotFor(threadId);
  if (found?.slot.run.running) {
    found.slot.sendNow = id;
    changed();
    stopThreadRun(found.key);
    return;
  }
  sendQueued(threadId, id);
}

/** The same images with thumbnails of their own: the old ones go with the old answer. */
function againImages(images: readonly DraftImage[]): DraftImage[] {
  return images.map((image) => ({
    ...image,
    url:
      image.url !== "" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(image.file)
        : "",
  }));
}

/**
 * "Stop and retry" for an answer that may be stuck: stop it, and send the
 * same message again (the same words, images, mode and model) first in line,
 * ahead of anything waiting. False when nothing runs.
 */
export function stopAndRetry(threadId: string): boolean {
  const found = slotFor(threadId);
  if (!found?.slot.run.running) return false;
  const { key, slot } = found;
  nextQueued += 1;
  const id = `queued-${nextQueued}`;
  const queue: Queue = queues.get(key) ?? {
    items: [],
    paused: null,
    target: slot.target,
    next: null,
  };
  queue.items = [
    {
      id,
      text: slot.run.prompt,
      images: againImages(slot.images),
      mode: slot.mode,
      model: slot.model,
      effort: slot.effort,
      ...(slot.run.sentText !== undefined
        ? { agentText: slot.run.sentText }
        : {}),
    },
    ...queue.items,
  ];
  queues.set(key, queue);
  sendQueuedNow(key, id);
  return true;
}

/**
 * "Send now and steer": the words go at once. While the agent answers, the
 * answer is stopped and they go as the next turn, first in line, with a note
 * that the last answer was cut short (`STEER_NOTE`); the bubble says which
 * happened. When nothing runs it is a plain send.
 */
export function steerNow(
  target: RunTarget,
  text: string,
  images: readonly DraftImage[],
  mode: RunMode,
  model: string | null,
  effort: RunEffort | null = null,
): boolean {
  if (!target.cwd) return false;
  const found = slotFor(target.id);
  if (!found?.slot.run.running) return false;
  const { key, slot } = found;
  nextQueued += 1;
  const id = `queued-${nextQueued}`;
  const queue: Queue = queues.get(key) ?? {
    items: [],
    paused: null,
    target: slot.target,
    next: null,
  };
  queue.items = [
    { id, text, images: [...images], mode, model, effort, steer: true },
    ...queue.items,
  ];
  queues.set(key, queue);
  sendQueuedNow(key, id);
  return true;
}

/**
 * Whether "Send now" on this agent's running answer reaches it without a
 * stop: the agent takes more words while it works, and the app can send them.
 */
export function steersLive(vendor: string): boolean {
  return (
    LIVE_STEER_AGENTS.includes(vendor) &&
    typeof threadsBridge()?.steerThread === "function"
  );
}

/**
 * "Send now" into the running answer, with no stop: the words go to the
 * agent, which reads them after its current step, and they show in the
 * answer at once as yours, marked sent while it worked. False when they did
 * not go (another agent, an older app, an answer that just ended, images):
 * the caller then sends them the old way.
 */
export async function steerLive(
  threadId: string,
  text: string,
  images: readonly DraftImage[] = [],
): Promise<boolean> {
  const found = slotFor(threadId);
  if (!found) return false;
  const { key, slot } = found;
  if (!slot.run.running || images.length > 0 || !steersLive(slot.vendor)) {
    return false;
  }
  let reply: ThreadSteerReply | null;
  try {
    reply =
      (await threadsBridge()?.steerThread?.({ threadId: key, text })) ?? null;
  } catch {
    return false;
  }
  if (!reply?.ok) return false;
  // The answer was read into the chat already: the chat shows the words from there.
  if (slots.get(key) !== slot) return true;
  // The run may have ended while the words went; they still went to it.
  slot.run = {
    ...slot.run,
    parts: [
      ...slot.run.parts,
      { kind: "said", text, at: new Date().toISOString() },
    ],
  };
  changed();
  return true;
}

/** The message a chat busy elsewhere never got, as it was sent. */
function unsentSlot(threadId: string): Slot | null {
  const slot = slots.get(threadId);
  return slot && !slot.run.running && slot.run.unsent === true ? slot : null;
}

/**
 * "Try again" on a message the chat never got (it ran in another window):
 * the same words, images, mode and model to the same chat. False when there
 * is no such message.
 */
export function tryUnsentAgain(threadId: string): boolean {
  const slot = unsentSlot(threadId);
  if (!slot) return false;
  void startRun(
    slot.target,
    slot.run.prompt,
    againImages(slot.images),
    slot.mode,
    slot.model,
    (sid, from) => (doneFor.get(threadId) ?? slot.onDone)(sid, from),
    slot.effort,
    slot.run.sentText !== undefined ? { agentText: slot.run.sentText } : {},
  );
  return true;
}

/**
 * "Try again with" another model, after the agent refused the one an answer
 * was sent with: the same words, images, mode and effort (and, for a fork's
 * or a switch's first message, the same carried chat) to the same chat, on
 * `model`. A new chat the agent did start runs on as that chat. False when
 * the chat's last answer did not end with an error.
 */
export function sendAgainOn(threadId: string, model: string): boolean {
  const slot = slots.get(threadId);
  if (!slot || slot.run.running || slot.run.error === null || slot.run.unsent) {
    return false;
  }
  const target: RunTarget = slot.newChat
    ? slot.target
    : { ...slot.target, id: threadId, newChat: false };
  void startRun(
    target,
    slot.run.prompt,
    againImages(slot.images),
    slot.mode,
    model,
    (sid, from) => (doneFor.get(threadId) ?? slot.onDone)(sid, from),
    slot.effort,
    slot.run.sentText !== undefined ? { agentText: slot.run.sentText } : {},
  );
  return true;
}

/**
 * "Continue in a copy" on a message the chat never got: a new Claude Code
 * chat, `copyId`, starts with the whole chat (`--fork-session`) and gets the
 * same message. The page opens `copyId` as its new chat to watch the answer,
 * and the view there hears when it ends. False when there is no such message.
 */
export function continueInCopy(threadId: string, copyId: string): boolean {
  const slot = unsentSlot(threadId);
  if (!slot || copyId === threadId) return false;
  const images = againImages(slot.images);
  dropSlot(threadId);
  changed();
  void startRun(
    { ...slot.target, id: copyId, newChat: true },
    slot.run.prompt,
    images,
    slot.mode,
    slot.model,
    (sid, from) => doneFor.get(copyId)?.(sid, from),
    slot.effort,
    {
      ...(slot.run.sentText !== undefined
        ? { agentText: slot.run.sentText }
        : {}),
      forkOf: threadId,
      // A copy carries the chat itself: no "Where you left off" brief.
      leftOff: false,
    },
  );
  return true;
}

/** Let a paused line flow again, starting with its first message. */
export function resumeQueue(threadId: string): void {
  const queue = queues.get(threadId);
  if (!queue) return;
  queue.paused = null;
  if (slots.get(threadId)?.run.running) {
    changed();
    return;
  }
  flush(threadId);
}

/** How one send differs from the box's own settings. */
export interface SendOptions {
  /** Send in another mode than the box's ("Build this"). */
  mode?: RunMode;
  /** Words the agent gets before the message (a fork's carried chat); the bubble shows only the message. */
  preface?: string;
  /** Run in this folder instead of the chat's (a new chat's new worktree). */
  cwd?: string;
  /** False: the person switched off a new chat's "Where you left off" card. */
  leftOff?: boolean;
  /** The chats that card left out (the one open beside the new chat), by session ids. */
  leftOffExclude?: readonly string[];
  /**
   * Send to this chat, on this model and effort, instead of the box's: a switch
   * made in code (the limit relay) sends before the page has drawn the new target.
   */
  to?: { target: RunTarget; model: string | null; effort: RunEffort | null };
}

export function useThreadRun(
  thread: RunTarget | null,
  mode: RunMode,
  model: string | null,
  onDone: RunDone,
  /** How hard the agent thinks; null keeps its own default. */
  effort: RunEffort | null = null,
  /** When the chat was last read from disk: each new read asks the app what runs there. */
  readAt = 0,
): {
  run: LiveRun | null;
  /**
   * Sends now, or queues while the agent answers. True when the words were
   * taken. `options.mode` sends in another mode than the box's ("Build this").
   */
  send: (
    text: string,
    images?: readonly DraftImage[],
    options?: SendOptions,
  ) => Promise<boolean>;
  /**
   * "Send now": into the running answer where the agent takes it
   * (`steerLive`), else stop the answer and send this as the next turn (`steerNow`).
   */
  steer: (text: string, images?: readonly DraftImage[]) => Promise<boolean>;
  stop: () => void;
  /** "Stop and retry": stop the answer and send the same message again. */
  retry: () => void;
  clear: () => void;
  /** The chat's "Up next" line, or null when nothing waits. */
  queue: QueueView | null;
} {
  const threadId = thread?.id ?? null;
  useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  const found = threadId ? slotFor(threadId) : null;
  const run = found?.slot.run ?? null;
  const queueKey = found?.key ?? threadId;

  useEffect(() => {
    if (threadId) doneFor.set(threadId, onDone);
  }, [threadId, onDone]);

  // An answer the app runs in this chat that the page does not show (a reload, or
  // a send the app took only after the page last asked) shows again. Asked when
  // the chat opens, each time it is read again, and when you come back to the
  // window: asked only on open, a send that waited for the answer before it to
  // exit met "nothing runs", and the chat looked stuck while its agent worked.
  // A chat whose answer the page already shows is not asked (`rejoinRun`).
  const rejoinable = thread !== null && !thread.newChat;
  const latest = useRef({ thread, onDone });
  latest.current = { thread, onDone };
  useEffect(() => {
    if (!rejoinable) return;
    const ask = (): void => {
      const { thread: open, onDone: done } = latest.current;
      if (!open || open.id !== threadId) return;
      void rejoinRun(open, done);
    };
    const onVisible = (): void => {
      if (document.visibilityState === "visible") ask();
    };
    ask();
    window.addEventListener("focus", ask);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", ask);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [threadId, rejoinable, readAt]);

  const send = useCallback(
    async (
      text: string,
      images: readonly DraftImage[] = [],
      options: SendOptions = {},
    ): Promise<boolean> => {
      const where = options.to?.target ?? thread;
      if (!where || !where.cwd || !threadsBridge()?.sendToThread) {
        return false;
      }
      const target = chatOf(where);
      const runModel = options.to ? options.to.model : model;
      const runEffort = options.to ? options.to.effort : effort;
      const runMode = options.mode ?? mode;
      const runningSlot = slotFor(target.id);
      const qKey = runningSlot?.key ?? target.id;
      const waiting = queues.get(qKey);
      const busy =
        runningSlot?.slot.run.running === true ||
        (waiting?.next ?? null) !== null;
      if (!busy) {
        return startRun(
          target,
          text,
          images,
          runMode,
          runModel,
          onDone,
          runEffort,
          {
            ...(options.preface
              ? { agentText: `${options.preface}\n\n${text}` }
              : {}),
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.leftOff === false ? { leftOff: false } : {}),
            ...(options.leftOffExclude?.length
              ? { leftOffExclude: options.leftOffExclude }
              : {}),
          },
        );
      }
      nextQueued += 1;
      const queue: Queue = waiting ?? {
        items: [],
        paused: null,
        // The folder the run went to (a new worktree), not only the box's.
        target: runningSlot?.slot.target ?? target,
        next: null,
      };
      queue.items = [
        ...queue.items,
        {
          id: `queued-${nextQueued}`,
          text,
          images: [...images],
          mode: runMode,
          model: runModel,
          effort: runEffort,
        },
      ];
      queues.set(qKey, queue);
      changed();
      return true;
    },
    [thread, mode, model, onDone, effort],
  );

  const steer = useCallback(
    async (text: string, images: readonly DraftImage[] = []) => {
      if (!thread) return false;
      // Claude Code takes the words into its running answer, with no stop.
      if (await steerLive(thread.id, text, images)) return true;
      // Any other agent: stop the answer and send them as the next turn.
      if (steerNow(thread, text, images, mode, model, effort)) return true;
      // Nothing runs now: a plain send.
      return send(text, images);
    },
    [thread, mode, model, effort, send],
  );

  const stop = useCallback(() => {
    if (threadId) stopThreadRun(threadId);
  }, [threadId]);

  const retry = useCallback(() => {
    if (threadId) stopAndRetry(threadId);
  }, [threadId]);

  const clear = useCallback(() => {
    if (!threadId || !slots.has(threadId)) return;
    if (slotFor(threadId)?.slot.run.running) return;
    dropSlot(threadId);
    changed();
    // The answer is part of the chat now: the next one in line may go.
    if (queues.get(threadId)?.next) flush(threadId);
  }, [threadId]);

  const items = queueKey ? queues.get(queueKey)?.items : undefined;
  const paused = queueKey ? (queues.get(queueKey)?.paused ?? null) : null;
  const queue = useMemo((): QueueView | null => {
    if (!queueKey || !items || items.length === 0) return null;
    return {
      items,
      paused,
      remove: (id) => removeQueued(queueKey, id),
      move: (id, index) => moveQueued(queueKey, id, index),
      edit: (id, text) => editQueued(queueKey, id, text),
      hold: (id) => holdQueued(queueKey, id),
      sendNow: (id) => sendQueuedNow(queueKey, id),
      resume: () => resumeQueue(queueKey),
    };
  }, [queueKey, items, paused]);

  return { run, send, steer, stop, retry, clear, queue };
}
