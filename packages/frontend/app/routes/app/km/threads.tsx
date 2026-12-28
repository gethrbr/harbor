/**
 * `/threads`: every agent chat on this computer, with what Harbor did in it
 * (HARBOR_CODE_PLAN.md, step 1). The list on the left, the open chat with its
 * memory lines in the middle, and "Memory in this thread" on the right; on a
 * narrow window that card opens from the bar's side panel button. j and k walk
 * the list; the box under the chat writes to the agent and carries it on.
 * Threads can be renamed, pinned and archived on this computer
 * (thread-marks.ts), and the page's other keys are in use-thread-keys.ts.
 *
 * The desktop app reads the threads with `harbor threads --json`. A plain
 * browser cannot, so the page says to open the app.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  AnimatePresence,
  motion,
  MotionConfig,
  useReducedMotion,
} from "framer-motion";
import {
  Combine,
  GitFork,
  MessagesSquare,
  PanelRight,
  SquarePen,
} from "lucide-react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { kmKeys, useSummary } from "@/components/km/api";
import { EmptyState } from "@/components/km/empty-state";
import { QUIET_BUTTON } from "@/components/km/filter-bar";
import { useWriteItems } from "@/components/km/item-writes";
import { KM_FOCUS, PageBar } from "@/components/km/parts";
import { KM_NAMES } from "@/components/km/paths";
import { MANAGER_TOAST, managerError } from "@/components/km/rule-panel";
import { undoHistory } from "@/components/km/session-store";
import { undoAll } from "@/components/km/skill-sheet";
import {
  refusedRetry,
  startModel,
} from "@/components/km/threads/account-models";
import { AccountPicker } from "@/components/km/threads/account-picker";
import {
  DEFAULT_ACCOUNT,
  moveChatAccount,
  setChatAccount,
  useChatAccount,
} from "@/components/km/threads/agent-accounts";
import {
  sameChats,
  type TitleCandidate,
  titleCandidates,
  titleScope,
  useAiTitles,
  useSeenRows,
  withAiTitles,
} from "@/components/km/threads/ai-titles";
import { watchApprovalNotices } from "@/components/km/threads/approval-notice";
import { useWaitingThreads } from "@/components/km/threads/approvals-store";
import {
  type DraftImage,
  imageNote,
} from "@/components/km/threads/attachments";
import {
  ChatGuardrailsContext,
  useChatGuardrails,
} from "@/components/km/threads/chat-guardrails";
import type { ModelRetry } from "@/components/km/threads/chat-parts";
import {
  CHAT_GC_MS,
  CHAT_STALE_MS,
  useChatPrefetch,
  useLateLearnings,
} from "@/components/km/threads/chat-prefetch";
import {
  defaultAgent,
  defaultEffort,
  defaultMode,
  newChatDefaults,
  useChatPrefs,
  worktreeByDefault,
} from "@/components/km/threads/chat-prefs";
import { ThreadsSkeleton } from "@/components/km/threads/chat-skeleton";
import { chatTally } from "@/components/km/threads/chat-tally";
import {
  ChatToFixContext,
  useChatToFix,
  useToFixBySession,
} from "@/components/km/threads/chat-to-fix";
import {
  ResizeHandle,
  useColumnWidth,
} from "@/components/km/threads/column-resize";
import {
  combinedInto,
  combinedTitle,
  type CombineSource,
  rememberCombine,
  useCombines,
} from "@/components/km/threads/combine";
import { ModePicker } from "@/components/km/threads/composer";
import {
  type ComposerHelp,
  ComposerHelpContext,
} from "@/components/km/threads/composer-help";
import {
  readChatEfforts,
  readEfforts,
  runModeFor,
  shownEffort,
  writeChatEffort,
  writeEffort,
} from "@/components/km/threads/composer-options";
import { openComposerPicker } from "@/components/km/threads/composer-pickers";
import { DeleteThreadDialog } from "@/components/km/threads/delete-thread";
import type { DenialActions } from "@/components/km/threads/denied-offer";
import { EffortPicker } from "@/components/km/threads/effort-picker";
import {
  ChatFolderContext,
  FileViewContext,
} from "@/components/km/threads/file-link";
import {
  FILE_FLOATING_WIDTH,
  FILE_WIDTH,
  FileView,
} from "@/components/km/threads/file-view";
import {
  forkOrigin,
  type PendingFork,
  pendingFork,
  rememberFork,
} from "@/components/km/threads/forks";
import {
  HandOffButton,
  useHandoffRows,
} from "@/components/km/threads/handoff-parts";
import {
  handoffMarks,
  originOfFolder,
  useHandoffLinks,
  waitingIn,
} from "@/components/km/threads/handoffs";
import {
  HarborHereHint,
  useListedProjects,
} from "@/components/km/threads/harbor-here";
import { useHeldView } from "@/components/km/threads/held-view";
import { pageListStep } from "@/components/km/threads/list-keys";
import {
  type AgentThread,
  agentName,
  canWriteTo,
  chatLines,
  chatPollMs,
  isWritableAgent,
  keepLearned,
  promptTitle,
  newChatFolders,
  recentFolders,
  type RunEffort,
  type RunMode,
  snapshotLines,
  type ThreadDetail,
  type ThreadFilter,
  type ThreadLearning,
  type ThreadMessage,
  threadAgents,
  threadRepos,
  threadsBridge,
} from "@/components/km/threads/model";
import {
  AgentModelPicker,
  ranOnModel,
  useAgentCatalog,
} from "@/components/km/threads/model-picker";
import { FADE, PANEL_SPRING } from "@/components/km/threads/motion";
import { NewChatView } from "@/components/km/threads/new-chat";
import {
  folderRows,
  NewChatButton,
} from "@/components/km/threads/new-chat-button";
import { focusRegion } from "@/components/km/threads/page-regions";
import {
  BUILD_PLAN_EVENT,
  BUILD_WORDS,
  clearPlan,
} from "@/components/km/threads/plans";
import { readFocus, writeFocus } from "@/components/km/threads/project-looks";
import { RelayBackContext } from "@/components/km/threads/relay-cards";
import {
  useClearEndOnLeave,
  useRunEnds,
} from "@/components/km/threads/run-ends";
import { OPEN_THREAD_EVENT } from "@/components/km/threads/run-notice";
import { readTakesOver } from "@/components/km/threads/run-retire";
import { sendToChat } from "@/components/km/threads/scripts-model";
import { useSecondOpinion } from "@/components/km/threads/second-opinion";
import {
  useKeptOpinions,
  withoutOpinions,
} from "@/components/km/threads/second-opinion-model";
import {
  addSentChat,
  chatOfDraft,
  draftsByChat,
  dropSentChat,
  filterSentChats,
  hasSentChat,
  listSentChatAs,
  type SentChat,
  sentChatId,
  sentChatRow,
  useSentChats,
} from "@/components/km/threads/sent-chats";
import {
  FLOATING_WIDTH,
  SIDE_WIDTH,
  type SideTab,
  sideTabAfter,
  ThreadSidePanel,
} from "@/components/km/threads/side-panel";
import { untilLabel } from "@/components/km/threads/snooze";
import {
  activeSegment,
  groupOf,
  mergeDetails,
  openedAs,
  pendingLine,
  sessionsOf,
  type SwitchGroup,
  useSwitchGroups,
  withoutSwitched,
} from "@/components/km/threads/switches";
import {
  TerminalButton,
  TerminalDrawer,
} from "@/components/km/threads/terminal-drawer";
import { usePublishThreadCommands } from "@/components/km/threads/thread-commands";
import { FIND_EVENT } from "@/components/km/threads/thread-find";
import {
  groupInbox,
  inboxOrder,
  needsYouElsewhere,
} from "@/components/km/threads/thread-inbox";
import {
  RENAME_EVENT,
  showRowByKey,
  shownRowIds,
  ThreadList,
} from "@/components/km/threads/thread-list";
import {
  arrangeThreads,
  carryMarks,
  isArchived,
  titleOf,
  useThreadMarks,
} from "@/components/km/threads/thread-marks";
import {
  type ChatReading,
  type ComposerTarget,
  ThreadView,
} from "@/components/km/threads/thread-view";
import { useAgentSwitch } from "@/components/km/threads/use-agent-switch";
import { useCombineFlow } from "@/components/km/threads/use-combine";
import { useHandoffFlow } from "@/components/km/threads/use-handoff";
import { useLimitRelay } from "@/components/km/threads/use-limit-relay";
import { useSideDocked } from "@/components/km/threads/use-side-docked";
import {
  focusReplyBox,
  focusThreadSearch,
  slotOf,
  type ThreadKeyAction,
  useThreadKeys,
} from "@/components/km/threads/use-thread-keys";
import {
  continueInCopy,
  forgetDraft,
  linkSaves,
  type RunTarget,
  sendAgainOn,
  useNewChatIds,
  useRunningThreads,
  useRunStarts,
  useThreadRun,
} from "@/components/km/threads/use-thread-run";
import { useWideWindow } from "@/components/km/threads/use-wide-window";
import { useHowTosHere } from "@/components/km/threads/work-here";
import {
  harborWorktreeOf,
  workingThread,
} from "@/components/km/threads/worktrees";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import {
  undoRefusalSentence,
  useLinkSaves,
  useUndoLearning,
} from "@/lib/api/session-learnings";
import { cn } from "@/lib/utils";

export function meta(): { title: string }[] {
  return [{ title: `${KM_NAMES.threads} | Harbor` }];
}

const THREADS_KEY = ["km", "threads"] as const;

/** A project as the summary names it. */
/** What a new chat's first message went with, kept for the chat it becomes. */
interface NewSend {
  effort: RunEffort | null;
  /** The model picked for it; the chat it becomes goes on with it. */
  model: string | null;
  /** The chat it was forked from, and your words, for its link back and its name. */
  fork: { origin: { fromId: string; title: string }; firstText: string } | null;
  /** The chats it combined, for their links and its name (`combine.ts`). */
  combine?: readonly CombineSource[];
}

interface ProjectName {
  id: string;
  name: string;
}

/**
 * The project a thread ran in; null when Harbor has none for it. Harbor names
 * a project by its folder (`~/harbor` is "harbor") while a thread's repo name
 * comes from its git remote ("harbor-cloud"), so the folder is tried first.
 */
function projectOf(
  thread: AgentThread,
  repos: readonly ProjectName[],
): ProjectName | null {
  const folder = thread.cwd?.split("/").filter(Boolean).pop() ?? null;
  for (const name of [folder, thread.repo]) {
    const found = name ? repos.find((repo) => repo.name === name) : undefined;
    if (found) return found;
  }
  return null;
}

/** True while a key press belongs to a field, not to the list. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
  );
}

/** Why the page cannot read threads here, or null when it can. */
function cannotRead(): { title: string; description: string } | null {
  const bridge = threadsBridge();
  if (!bridge) {
    return {
      title: "Open the Harbor app to see your threads",
      description:
        "Threads are read from this computer, which only the desktop app can do. Run harbor app, or harbor threads in your terminal.",
    };
  }
  if (!bridge.threads) {
    return {
      title: "Restart Harbor to see your threads",
      description:
        "This copy of the app was opened before Threads arrived. Quit Harbor and open it again.",
    };
  }
  return null;
}

async function readChat(id: string): Promise<ThreadDetail> {
  const read = threadsBridge()?.thread;
  if (!read) throw new Error("This copy of the app cannot read a whole chat.");
  const reply = await read(id);
  if (!reply.ok) throw new Error(reply.error);
  return reply.thread;
}

/** The chat read again, waiting for what Harbor learned (`--wait-learned`). */
async function readChatLearned(id: string): Promise<ThreadDetail> {
  const read = threadsBridge()?.thread;
  if (!read) throw new Error("This copy of the app cannot read a whole chat.");
  const reply = await read(id, { waitLearned: true });
  if (!reply.ok) throw new Error(reply.error);
  return reply.thread;
}

/** The newest copy of a chat already read, under any `at`, or undefined. */
function readBefore(client: QueryClient, id: string): ThreadDetail | undefined {
  const reads = client.getQueriesData<ThreadDetail>({
    queryKey: [...THREADS_KEY, "chat", id],
  });
  let newest: { at: number; detail: ThreadDetail } | null = null;
  for (const [key, detail] of reads) {
    if (!detail) continue;
    const at = client.getQueryState(key)?.dataUpdatedAt ?? 0;
    if (!newest || at > newest.at) newest = { at, detail };
  }
  return newest?.detail;
}

/**
 * A chat read whole and fresh, for Combine: every session of a chat that moved
 * between agents, as the chat view merges them. A session that cannot be read
 * now falls back to the copy last read; a chat none of whose sessions can be
 * read throws why.
 */
async function readWholeChat(
  client: QueryClient,
  groups: readonly SwitchGroup[],
  id: string,
): Promise<ThreadDetail> {
  const readOne = async (sessionId: string): Promise<ThreadDetail> => {
    try {
      return await readChat(sessionId);
    } catch (failure) {
      const kept = readBefore(client, sessionId);
      if (kept) return kept;
      throw failure;
    }
  };
  const group = groupOf(groups, id);
  if (!group) return readOne(id);
  const parts = await Promise.all(
    sessionsOf(group).map(async (segment) => ({
      detail: await readOne(segment.sessionId).catch(() => null),
      vendor: segment.vendor,
    })),
  );
  const found = parts.flatMap((part) =>
    part.detail ? [{ detail: part.detail, vendor: part.vendor }] : [],
  );
  if (found.length === 0) return readOne(id);
  const active = activeSegment(group);
  return mergeDetails(found, { id: active.sessionId, vendor: active.vendor });
}

/** How often, and how many times, a new chat is looked for in the list before it opens. */
const LISTED_GAP_MS = 400;
const LISTED_TRIES = 15;

/**
 * Reads the list again until it has the new chat (6 seconds at most). Opened
 * before the list knows it, the page fell back to the first chat in the list
 * for a moment, then jumped to the new one.
 */
async function untilListed(
  client: QueryClient,
  sessionId: string,
): Promise<void> {
  for (let attempt = 0; attempt < LISTED_TRIES; attempt += 1) {
    if (attempt > 0) {
      await new Promise((done) => setTimeout(done, LISTED_GAP_MS));
    }
    await client.invalidateQueries({ queryKey: THREADS_KEY });
    const listed = client.getQueryData<AgentThread[]>(THREADS_KEY) ?? [];
    if (listed.some((thread) => thread.id === sessionId)) return;
  }
}

/**
 * A chat Harbor is about to open by itself (a new chat's first answer, a
 * picked-up handoff, a switch to another agent), read into the cache under
 * the key it opens with, so it opens already drawn. Opened before the read,
 * its column fell back to the empty "reading" state for a beat and grew back.
 * Copilot and Cursor write a chat's file a moment after the answer ends, so a
 * read with no messages yet is tried again, as `untilListed` does, rather than
 * opened empty. A read that fails leaves the chat to its own read and error.
 */
async function readBeforeOpening(
  client: QueryClient,
  sessionId: string,
): Promise<void> {
  if (!threadsBridge()?.thread) return;
  for (let attempt = 0; attempt < LISTED_TRIES; attempt += 1) {
    if (attempt > 0) {
      await new Promise((done) => setTimeout(done, LISTED_GAP_MS));
    }
    let detail: ThreadDetail;
    try {
      detail = await readChat(sessionId);
    } catch {
      // The chat's own read says what went wrong once it opens.
      return;
    }
    const last = attempt === LISTED_TRIES - 1;
    if (detail.messages.length === 0 && !last) continue;
    const listed = client.getQueryData<AgentThread[]>(THREADS_KEY) ?? [];
    const at = listed.find((thread) => thread.id === sessionId)?.at ?? null;
    client.setQueryData([...THREADS_KEY, "chat", sessionId, at], detail);
    return;
  }
}

/**
 * The chat `step` rows from the open one, in the order the list draws them
 * (under their projects, a folded project's chats skipped), not the order the
 * chats came in; that order only when no list is drawn. Null with none.
 */
function steppedId(
  shown: readonly AgentThread[],
  openId: string | null,
  step: number,
): string | null {
  const drawn = shownRowIds();
  const ids = drawn.length > 0 ? drawn : shown.map((thread) => thread.id);
  const at = openId === null ? -1 : ids.indexOf(openId);
  return ids[Math.min(ids.length - 1, Math.max(0, at + step))] ?? null;
}

async function readThreads(): Promise<AgentThread[]> {
  const read = threadsBridge()?.threads;
  if (!read) return [];
  const reply = await read();
  if (!reply.ok) throw new Error(reply.error);
  return reply.threads;
}

const MODE_KEY = "harbor.threads.mode";

/** The mode last picked on this computer; "ask" until one is. */
function readMode(): RunMode {
  const kept =
    typeof window === "undefined"
      ? null
      : window.localStorage.getItem(MODE_KEY);
  return kept === "edits" || kept === "full" || kept === "plan" ? kept : "ask";
}

/** The thread list's own width, and how far it can be dragged. */
const LIST_WIDTH = 320;
const LIST_LIMITS = { min: 240, max: 480 };
/** How far the right panel can be dragged, on any tab. */
const SIDE_LIMITS = { min: 260, max: 760 };

// New-chat send metadata kept across route unmounts so leaving /threads while
// a newly started chat is still answering never drops its model/effort/fork/combine.
const pendingNewSends = new Map<string, NewSend>();

export default function ThreadsPage(): React.ReactElement {
  const blocked = cannotRead();
  const { data, error, isPending, refetch, isRefetching } = useQuery({
    queryKey: THREADS_KEY,
    queryFn: readThreads,
    enabled: blocked === null,
    refetchInterval: 15_000,
  });
  const [params, setParams] = useSearchParams();
  // Focus (the project the list keeps to) holds across restarts.
  const [filter, setFilterState] = useState<ThreadFilter>(() => ({
    query: "",
    repo: readFocus(),
    agent: null,
  }));
  const setFilter = useCallback((next: ThreadFilter): void => {
    writeFocus(next.repo);
    setFilterState(next);
  }, []);
  const [memoryOpen, setMemoryOpen] = useState(false);
  // The right column's tab, Memory or Changes, kept across chats.
  const [sideTab, setSideTab] = useState<SideTab>("memory");
  // A file Cmd+clicked in a reply, shown in the right column in place of the
  // tabs (file-view.tsx); it belongs to the chat it was opened from.
  const [viewed, setViewed] = useState<{ id: string; path: string } | null>(
    null,
  );
  // Both side columns can be dragged, within limits (column-resize.tsx);
  // the right one keeps a width per tab, as each tab has its own.
  const listColumn = useColumnWidth("list", LIST_WIDTH, LIST_LIMITS);
  const sideColumn = useColumnWidth(
    viewed ? "side:file" : `side:${sideTab}`,
    viewed ? FILE_WIDTH : SIDE_WIDTH[sideTab],
    SIDE_LIMITS,
  );
  // The column widens for Changes; under reduced motion it jumps instead.
  const widen = useReducedMotion() ? { duration: 0 } : PANEL_SPRING;
  // Wide: the memory card sits beside the chat. Narrow: it slides in over the
  // chat's right edge from the bar's side panel button, and out the same way.
  const wide = useWideWindow();
  const memoryFloating = !wide && memoryOpen;
  // On a wide window the side column is docked; the same button hides it, and
  // the choice is kept, as the column's width is.
  const [sideDocked, toggleDocked] = useSideDocked();
  const toggleSide = (): void => {
    // A file in view is part of the column: the button hides both.
    if (viewed) {
      setViewed(null);
      if (wide && sideDocked) toggleDocked();
      if (!wide) setMemoryOpen(false);
      return;
    }
    if (wide) toggleDocked();
    else setMemoryOpen((shownNow) => !shownNow);
  };
  const sidePressed = viewed !== null || (wide ? sideDocked : memoryOpen);
  useEffect(() => {
    if (!memoryFloating) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (typing(event.target)) return;
      setMemoryOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [memoryFloating]);
  // One clock for the whole render, so every row's "4m" agrees.
  const now = new Date();

  // AI titles (ai-titles.ts): asked for the chats the list shows (set below, once `shown`
  // is known), each in place of the local rule's title as it lands.
  const [titleAsks, setTitleAsks] = useState<TitleCandidate[]>([]);
  const aiTitles = useAiTitles(titleAsks, useChatPrefs().prefs.aiTitles);
  // New chats whose first message went out and that the list has not read
  // yet (their agent writes the chat's file only once it starts): kept in a
  // module store so leaving /threads and coming back never drops them.
  const sentChats = useSentChats();
  // The id each new chat's agent named it while it still answers: its
  // stand-in goes as soon as the list reads the chat under that id.
  const newChatIds = useNewChatIds();
  const waitingToList = useMemo(() => {
    const read = data ?? [];
    return sentChats
      .filter(
        (sent) =>
          !read.some((thread) => thread.id === sentChatId(sent, newChatIds)),
      )
      .map((sent) => sent.thread);
  }, [data, sentChats, newChatIds]);
  const threads = useMemo(
    () => withAiTitles([...waitingToList, ...(data ?? [])], aiTitles),
    [data, waitingToList, aiTitles],
  );
  const dropSent = useCallback((id: string): void => {
    dropSentChat(id);
  }, []);
  const listSentAs = useCallback((id: string, listedAs: string): void => {
    listSentChatAs(id, listedAs);
  }, []);
  // Once the list has a sent chat, its stand-in goes for good. A chat its
  // agent named keeps the name and pin you gave its stand-in, as a Claude Code
  // chat does under the draft id it runs as.
  useEffect(() => {
    if (!data || sentChats.length === 0) return;
    const listed = (sent: SentChat): boolean =>
      data.some((thread) => thread.id === sentChatId(sent, newChatIds));
    if (sentChats.some(listed)) {
      for (const sent of sentChats.filter(listed)) {
        carryMarks(sent.thread.id, sentChatId(sent, newChatIds));
      }
      filterSentChats((sent) => !listed(sent));
    }
  }, [data, sentChats, newChatIds]);
  // The draft id each named new chat went out under, kept while the page
  // lives: its row keeps that key, so it stays put when the list reads it.
  const keptDrafts = useRef(new Map<string, string>());
  const draftKeys = useMemo(
    () => draftsByChat(sentChats, newChatIds, keptDrafts.current),
    [sentChats, newChatIds],
  );
  useEffect(() => {
    keptDrafts.current = draftKeys;
  }, [draftKeys]);
  // Your names, pins and archive, kept on this computer.
  const { marks, rename, pin, archive, markUnread, remove, snooze } =
    useThreadMarks();
  // Which chats each combined chat took in, kept on this computer (combine.ts).
  const combineLinks = useCombines();
  // The thread waiting on "Delete from Harbor?", or null.
  const [deleting, setDeleting] = useState<AgentThread | null>(null);
  // The folded Done section at the list's foot is open.
  const [doneOpen, setDoneOpen] = useState(false);
  // A chat that moved between agents shows once (switches.ts).
  const switchGroups = useSwitchGroups();
  // A second opinion's own chat stays out of the list (second-opinion-model.ts).
  const opinionChats = useKeptOpinions().sessions;
  const running = useRunningThreads();
  const runStarts = useRunStarts();
  const waiting = useWaitingThreads();
  const runEnds = useRunEnds();
  // Needs you, Pinned, the rest by day, and Done (thread-inbox.ts).
  const inbox = useMemo(() => {
    const kept = withoutOpinions(
      withoutSwitched(threads, switchGroups),
      opinionChats,
    );
    return groupInbox({
      live: arrangeThreads(kept, filter, marks, false).threads,
      done: arrangeThreads(kept, filter, marks, true).threads,
      pinned: marks.pinned,
      waiting,
      ends: runEnds,
      running,
    });
  }, [
    threads,
    switchGroups,
    opinionChats,
    filter,
    marks,
    waiting,
    runEnds,
    running,
  ]);
  // Focused on one project, the others' chats that need you, counted from
  // the whole list (the search and the agent filter aside).
  const elsewhere = useMemo(() => {
    if (filter.repo === null) return [];
    const kept = withoutOpinions(
      withoutSwitched(threads, switchGroups),
      opinionChats,
    );
    const all = { query: "", repo: null, agent: null };
    const whole = groupInbox({
      live: arrangeThreads(kept, all, marks, false).threads,
      done: arrangeThreads(kept, all, marks, true).threads,
      pinned: marks.pinned,
      waiting,
      ends: runEnds,
      running,
    });
    return needsYouElsewhere(whole.needsYou, filter.repo);
  }, [
    threads,
    switchGroups,
    opinionChats,
    filter.repo,
    marks,
    waiting,
    runEnds,
    running,
  ]);
  const shown = useMemo(() => inboxOrder(inbox, doneOpen), [inbox, doneOpen]);
  const listed = useMemo(() => inboxOrder(inbox, false), [inbox]);
  const pinnedIds = useMemo(() => new Set(marks.pinned), [marks.pinned]);
  const markedUnread = useMemo(() => new Set(marks.unread), [marks.unread]);
  const repos = useMemo(() => threadRepos(threads), [threads]);
  const agents = useMemo(() => threadAgents(threads), [threads]);
  // A stand-in's draft id opens the chat its agent named, once listed.
  const askedThread = params.get("thread");
  const draftChat = chatOfDraft(askedThread, sentChats, newChatIds, (id) =>
    (data ?? []).some((thread) => thread.id === id),
  );
  const askedId = openedAs(switchGroups, threads, draftChat);
  // "?new" shows the new-chat page instead of a thread.
  const startingNew = params.has("new");
  const open = startingNew
    ? null
    : (shown.find((t) => t.id === askedId) ??
      inbox.done.find((t) => t.id === askedId) ??
      shown[0] ??
      null);
  // The file shown beside this chat; another chat starts without one.
  const viewing = viewed && viewed.id === open?.id ? viewed.path : null;
  useEffect(() => {
    if (viewed && viewed.id !== open?.id) setViewed(null);
  }, [viewed, open?.id]);
  const closeFile = useCallback((): void => {
    setViewed(null);
    focusReplyBox();
  }, []);
  // The shown chats an AI title may be written for: the newest 30, the rows seen and the open
  // one (ai-titles.ts). Asked again only when that set changes.
  const seenRows = useSeenRows();
  const titleOpenId = open?.id ?? null;
  useEffect(() => {
    const scope = titleScope(shown, seenRows, titleOpenId);
    const next = titleCandidates(shown, running, marks.names, scope);
    setTitleAsks((before) => (sameChats(before, next) ? before : next));
  }, [shown, running, marks.names, seenRows, titleOpenId]);

  const openThread = (id: string): void => {
    const next = new URLSearchParams(params);
    next.delete("new");
    next.set("thread", id);
    setParams(next, { replace: true });
  };
  // The address follows a stand-in to the chat its agent named, so a reload
  // or a copied link opens that chat, not the draft no one can read.
  useEffect(() => {
    if (startingNew || !askedThread || !draftChat) return;
    if (draftChat !== askedThread) openThread(draftChat);
    // openThread reads the current params; it is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [startingNew, askedThread, draftChat]);
  // A fork waiting for its first message on the New chat page, or null.
  const [fork, setFork] = useState<PendingFork | null>(null);
  // The New chat page's first message went out: its chat answers on in the
  // list, and New chat starts another one instead of doing nothing.
  const draftSent = useRef(false);
  // Every id a New chat's first message went out under. `draftSent` is read
  // from this render only, so leaving the page before the first answer ended
  // kept the used id, and the next New chat ran as that chat in another folder.
  const sentNewIds = useRef(new Set<string>());
  const startNewChat = (): void => {
    setFork(null);
    const sent = draftSent.current;
    // As an update, so an id set just before (a copy's) is the one checked.
    setNewId((id) =>
      sent || sentNewIds.current.has(id) ? crypto.randomUUID() : id,
    );
    const next = new URLSearchParams(params);
    next.delete("thread");
    next.set("new", "");
    setParams(next, { replace: true });
  };

  // New chat from the header, the empty page or Cmd+N starts as Settings >
  // Chats says (agent, worktree); the folder picked last stays.
  const startFreshChat = (): void => {
    setNewChoice((choice) => ({ ...choice, ...newChatDefaults() }));
    startNewChat();
  };
  // The header's split button: New chat, started right away in this folder.
  const startChatIn = (folder: string): void => {
    setNewChoice((choice) => ({ ...choice, ...newChatDefaults(), folder }));
    startNewChat();
  };

  // j and k (or the arrows) walk the list, as on every list in Harbor.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented || typing(event.target)) return;
      // The arrows are the page's only when nothing focused takes them (list-keys.ts).
      const step = pageListStep(event.key, event.target);
      if (step === 0 || shown.length === 0) return;
      event.preventDefault();
      const nextId = steppedId(shown, open?.id ?? null, step);
      if (!nextId) return;
      const nextParams = new URLSearchParams(window.location.search);
      nextParams.set("thread", nextId);
      setParams(nextParams, { replace: true });
      showRowByKey(nextId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown, open, setParams]);

  // Done says so with Undo, from the row's menu and from E alike.
  const archiveThread = useCallback(
    (id: string, archived: boolean): void => {
      archive(id, archived);
      if (!archived) return;
      toast.success("Marked as done", {
        ...MANAGER_TOAST,
        description:
          "It comes back on its own when the chat moves on. Done is at the foot of the list.",
        action: { label: "Undo", onClick: () => archive(id, false) },
      });
    },
    [archive],
  );
  // "Remove worktree" in a row's menu; set further down, where runs are known.
  const removeWorktreeRef = useRef<(id: string) => void>(() => undefined);
  // Snooze says until when, with Undo, as Done does.
  const snoozeThread = useCallback(
    (id: string, until: Date): void => {
      snooze(id, until);
      toast.success(`Snoozed until ${untilLabel(until, new Date())}`, {
        ...MANAGER_TOAST,
        description:
          "It waits under Done and comes back then, marked unread. New activity brings it back sooner.",
        action: { label: "Undo", onClick: () => archive(id, false) },
      });
    },
    [snooze, archive],
  );
  const markActions = useMemo(
    () => ({
      rename,
      pin,
      archive: archiveThread,
      markUnread,
      remove: (id: string) =>
        setDeleting(threads.find((t) => t.id === id) ?? null),
      removeWorktree: (id: string) => removeWorktreeRef.current(id),
      snooze: snoozeThread,
    }),
    [rename, pin, archiveThread, markUnread, threads, snoozeThread],
  );

  // A click on "the agent is done" opens that chat (run-notice.ts).
  // Opening a thread you marked unread reads it. One shown only because the
  // chat asked for is filtered out or gone was not opened by you: it stays unread.
  const openId = open?.id ?? null;
  const readId = askedId === null || openId === askedId ? openId : null;
  useEffect(() => {
    if (readId) markUnread(readId, false);
  }, [readId, markUnread]);
  // A finished or failed run leaves Needs you once you move on from its chat.
  useClearEndOnLeave(openId);
  // The chat open before New chat, with every session of it: "Where you left
  // off" never lists the chat the person just came from.
  const [cameFrom, setCameFrom] = useState<string | null>(null);
  useEffect(() => {
    if (openId) setCameFrom(openId);
  }, [openId]);
  const beside = useMemo((): readonly string[] => {
    if (!cameFrom) return [];
    const group = groupOf(switchGroups, cameFrom);
    return group
      ? sessionsOf(group).map((segment) => segment.sessionId)
      : [cameFrom];
  }, [cameFrom, switchGroups]);
  const deleteThread = (thread: AgentThread): void => {
    remove(thread.id, true);
    toast.success("Deleted from Harbor", {
      ...MANAGER_TOAST,
      description: `${agentName(thread.vendor)}'s own chat files are still on this computer.`,
      action: { label: "Undo", onClick: () => remove(thread.id, false) },
    });
  };

  // Approval cards waiting while Harbor is in the background: a notification
  // and the dock badge (approval-notice.ts), for the app's life. Those and
  // a finished run's notification are titled with the chat's name.
  const noticeListRef = useRef({ threads, marks });
  noticeListRef.current = { threads, marks };
  useEffect(() => {
    watchApprovalNotices((id) => {
      const { threads: listed, marks: named } = noticeListRef.current;
      const thread = listed.find((t) => t.id === id);
      return thread
        ? { title: titleOf(thread, named), vendor: thread.vendor }
        : null;
    });
  }, []);

  const openRef = useRef(openThread);
  openRef.current = openThread;
  useEffect(() => {
    const onOpen = (event: Event): void => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id !== "string") return;
      openRef.current(id);
    };
    window.addEventListener(OPEN_THREAD_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_THREAD_EVENT, onOpen);
  }, []);

  // The page's other keys: new chat, next and previous thread from anywhere,
  // the box, the search, and pin, archive and rename for the open thread.
  useThreadKeys((action: ThreadKeyAction): boolean => {
    if (action === "new") {
      startFreshChat();
      return true;
    }
    if (action === "next" || action === "previous") {
      const step = action === "next" ? 1 : -1;
      const nextId = steppedId(shown, open?.id ?? null, step);
      if (!nextId || nextId === open?.id) return nextId !== null;
      openThread(nextId);
      showRowByKey(nextId);
      return true;
    }
    const slot = slotOf(action);
    if (slot !== null) {
      // Cmd+1 to 9: the Nth thread as the list shows it, pinned first.
      const target = shown[slot - 1];
      if (!target) return false;
      openThread(target.id);
      showRowByKey(target.id);
      return true;
    }
    if (action === "find") {
      if (!open) return false;
      window.dispatchEvent(new CustomEvent(FIND_EVENT));
      return true;
    }
    if (action === "reply" || action === "box") return focusReplyBox();
    if (action === "search") return focusThreadSearch();
    if (action === "region-next") return focusRegion(1);
    if (action === "region-previous") return focusRegion(-1);
    if (action === "model" || action === "mode" || action === "effort") {
      return openComposerPicker(action);
    }
    if (action === "side") {
      if (!open) return false;
      toggleSide();
      return true;
    }
    if (action === "side-next" || action === "side-previous") {
      if (!open) return false;
      // Shown first if hidden; focus follows the tab only from inside the panel.
      if (!sidePressed) toggleSide();
      const inPanel = Boolean(
        document.activeElement?.closest("[data-side-panel]"),
      );
      const next = sideTabAfter(sideTab, action === "side-next" ? 1 : -1);
      setSideTab(next);
      if (inPanel) {
        window.requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>(
              '[data-side-panel] [role="tab"][aria-selected="true"]',
            )
            ?.focus(),
        );
      }
      return true;
    }
    if (!open) return false;
    if (action === "pin") {
      pin(open.id, !pinnedIds.has(open.id));
      return true;
    }
    if (action === "archive") {
      archiveThread(open.id, !isArchived(open, marks));
      return true;
    }
    window.dispatchEvent(new CustomEvent(RENAME_EVENT, { detail: open.id }));
    return true;
  });

  // The box under the chat saves a rule for the thread's project.
  const summary = useSummary();
  const write = useWriteItems();
  const project = open ? projectOf(open, summary.data?.repos ?? []) : null;
  // The open thread's whole chat, where this app can read it; until it comes
  // (or in an app from before it), the chat is what the list already has.
  const canReadChat = Boolean(threadsBridge()?.thread);
  // A sent chat the list has not read yet is only its stand-in: there is no
  // chat to read under its id yet (none ever, under a draft id its agent
  // replaced), so it shows what you sent and the answer as it comes.
  const openStandIn =
    open !== null && waitingToList.some((sent) => sent.id === open.id);
  const client = useQueryClient();
  const chatQueryKey = [
    ...THREADS_KEY,
    "chat",
    open?.id ?? null,
    open?.at ?? null,
  ];
  const chat = useQuery({
    queryKey: chatQueryKey,
    // A read again under the same key (a running subagent's, below) keeps what
    // Harbor learned when Harbor is slow to say it this time.
    queryFn: async ({ queryKey }) => {
      const before =
        client.getQueryData<ThreadDetail>(queryKey) ??
        (open ? readBefore(client, open.id) : undefined);
      const read = await readChat(open?.id ?? "");
      // A read caught while the agent rewrites its file can come back empty:
      // the chat on screen stays rather than blanking for a beat.
      if (before && before.messages.length > 0 && read.messages.length === 0) {
        return before;
      }
      return keepLearned(client.getQueryData<ThreadDetail>(queryKey), read);
    },
    enabled: open !== null && canReadChat && !openStandIn,
    // The same chat read before shows at once while its newer copy is read:
    // the last read of this key, or of this chat under an older `at`.
    placeholderData: (previous, query) =>
      query?.queryKey[3] === open?.id
        ? previous
        : open
          ? readBefore(client, open.id)
          : undefined,
    // A chat that cannot be read says so after one more try, not after four.
    retry: 1,
    // Its key carries the chat's last change, so a read copy stays good;
    // chats read before stay in memory, so going back to one is instant.
    staleTime: CHAT_STALE_MS,
    gcTime: CHAT_GC_MS,
    // A subagent writes its own file, not the chat's, so the chat's `at` (and
    // this key) stays put while it works: read again every few seconds while
    // any is running, from Harbor or outside it, and stop once none is. Work
    // left in the background ends without a word when its process does, so
    // it is read again too, more slowly.
    refetchInterval: (query) => chatPollMs(query.state.data),
  });
  // Learnings that came after the chat fill in once Harbor answers.
  useLateLearnings({
    queryKey: chatQueryKey,
    detail: chat.isPlaceholderData ? undefined : chat.data,
    readLearned: readChatLearned,
  });
  // What the chat column shows while the whole chat is read (thread-view.tsx).
  const chatReading: ChatReading | null =
    !open || !canReadChat || openStandIn || chat.data !== undefined
      ? null
      : chat.isError
        ? {
            state: "failed",
            reason:
              chat.error instanceof Error
                ? chat.error.message
                : "the read did not finish",
            onRetry: () => void chat.refetch(),
            retrying: chat.isFetching,
          }
        : { state: "reading", waited: false };
  // Chats read ahead on intent, and the open one's neighbours (chat-prefetch.ts).
  const prefetch = useChatPrefetch({
    threads,
    order: shown,
    openId: open?.id ?? null,
    openReady: chatReading === null,
    base: THREADS_KEY,
    read: readChat,
    enabled: canReadChat,
    paused: running.size > 0,
  });
  // A chat that moved between agents reads as one, from every session.
  const agentSwitch = useAgentSwitch({
    groups: switchGroups,
    threads,
    open,
    openDetail: chat.data ?? null,
    read: readChat,
    queryKey: THREADS_KEY,
    enabled: canReadChat,
  });
  const detail = agentSwitch.detail;
  // The chat as its folder tools see it: when the agent moved its work to a
  // worktree or a second clone, the PR, Changes and Scripts tabs and the
  // terminal follow it there (`worktrees.ts`).
  const workingIn = detail?.workingIn ?? null;
  const here = useMemo(
    () => (open ? workingThread(open, workingIn) : null),
    [open, workingIn],
  );
  const lines = useMemo(
    () =>
      detail
        ? chatLines(detail.messages, detail.events, {
            learned: detail.learned,
            blocked: detail.blocked,
            sentBack: detail.sentBack,
            howTos: detail.howTos,
            peers: detail.peers,
            subagents: detail.subagents,
          })
        : open
          ? snapshotLines(open)
          : [],
    [detail, open],
  );
  // The handoffs this chat left or picked up (handoffs.ts), from every
  // session of a chat that moved between agents.
  const handoffRows = useHandoffRows();
  const handoffLinks = useHandoffLinks();
  const openHandoffs = useMemo(() => {
    if (!open) return [];
    const group = groupOf(switchGroups, open.id);
    return handoffMarks({
      sessionIds: group
        ? sessionsOf(group).map((segment) => segment.sessionId)
        : [open.id],
      vendor: open.vendor,
      messages:
        detail?.messages ??
        open.prompts.map((prompt) => ({
          role: "user" as const,
          text: prompt.text,
          at: prompt.at,
        })),
      rows: handoffRows.all,
      links: handoffLinks,
      threads,
      now: new Date(),
    });
  }, [open, switchGroups, detail, handoffRows.all, handoffLinks, threads]);
  const chatNote = !open
    ? null
    : detail?.source === "transcript"
      ? detail.truncated
        ? "Older messages are left out."
        : null
      : `Harbor keeps the last ${open.prompts.length} prompts of a chat. The whole chat is in ${agentName(open.vendor)}.`;

  // Hovering one of your messages offers Save as rule, for the thread's project.
  const saveRule = (text: string): void => {
    if (write.isPending) return;
    const where = project ? `in ${project.name}` : "in every project";
    write.mutate(
      {
        type: "add",
        text,
        target: { kind: "harbor", repoId: project?.id ?? null },
      },
      {
        onSuccess: ({ historyIds, wroteFiles }) => {
          toast.success("Rule saved", {
            ...MANAGER_TOAST,
            description: `Every agent ${where} gets it from Harbor on its next prompt.`,
            action:
              historyIds.length > 0
                ? {
                    label: "Undo",
                    onClick: () => void undoAll(historyIds, wroteFiles),
                  }
                : undefined,
          });
        },
        onError: (failure) => {
          managerError(
            "The rule was not saved",
            failure instanceof Error ? failure.message : undefined,
          );
        },
      },
    );
  };

  // The box writes to the agent; when its answer is done, the chat is read
  // again and the live copy gives way to the real one.
  const refreshChat = useCallback(() => {
    void client.invalidateQueries({ queryKey: THREADS_KEY });
    // What the run taught Harbor may be live now: the next new chat's
    // "starts with" list reads the rules again.
    void client.invalidateQueries({ queryKey: kmKeys.items() });
  }, [client]);

  // What an agent saves to Harbor in a run is tied to its chat as it is saved,
  // so the chat still shows it once it is read again.
  const linkSave = useLinkSaves();
  useEffect(() => {
    linkSaves(linkSave);
    return () => linkSaves(null);
  }, [linkSave]);

  // Undo on a "Harbor learned" line. A refusal says why and leaves the line.
  const undo = useUndoLearning();
  const undoLearning = useCallback(
    async (learning: ThreadLearning): Promise<boolean> => {
      try {
        const answer = await undo.mutateAsync(learning.id);
        if (!answer.ok) {
          managerError("Harbor kept this rule", undoRefusalSentence(answer));
          return false;
        }
        // A live rule it was leaves the "starts with" lists too.
        void client.invalidateQueries({ queryKey: kmKeys.items() });
        toast.success("Harbor will not use it", {
          ...MANAGER_TOAST,
          description: answer.reversed
            ? "It was live, so it is archived and agents stop getting it."
            : "It is taken back before any agent got it.",
        });
        return true;
      } catch (failure) {
        managerError(
          "The rule was not undone",
          failure instanceof Error ? failure.message : undefined,
        );
        return false;
      }
    },
    [undo, client],
  );

  // To fix, in the chat it came from: a learning waiting for review (or
  // disagreeing with a rule) is decided on its line and in the Memory panel,
  // with the review queue's own writes. A choice reads the chat again, so
  // the learning's state comes from Harbor.
  const afterFix = useCallback(() => {
    void client.invalidateQueries({ queryKey: [...THREADS_KEY, "chat"] });
    void client.invalidateQueries({ queryKey: kmKeys.items() });
  }, [client]);
  const chatToFix = useChatToFix(detail?.learned, afterFix);
  const toFixBySession = useToFixBySession();

  // Harbor's guardrails in the chat: what applies in the open chat's project
  // (the Memory panel), and the Blocked commands dialog that "Always ask me"
  // and "Always stop this" open on a command.
  const chatGuardrails = useChatGuardrails(open, project?.id ?? null);

  // After a no with a reason: the reason kept as a rule for the thread's
  // project ("Harbor learned" in the chat, with Undo). A refused command's
  // "Always ask me" comes from `chatGuardrails`.
  const denialActions: DenialActions = {
    where: project ? `in ${project.name}` : "in every project",
    saveRule: async (text) => {
      try {
        const { historyIds, wroteFiles } = await write.mutateAsync({
          type: "add",
          text,
          target: { kind: "harbor", repoId: project?.id ?? null },
        });
        return { historyIds, wroteFiles };
      } catch (failure) {
        managerError(
          "The rule was not saved",
          failure instanceof Error ? failure.message : undefined,
        );
        return null;
      }
    },
    undoRule: async ({ historyIds, wroteFiles }) => {
      for (const id of [...historyIds].reverse()) {
        if (!(await undoHistory(id, wroteFiles))) return false;
      }
      void client.invalidateQueries({ queryKey: kmKeys.items() });
      return true;
    },
  };

  // How much the agent may do, kept between chats on this computer.
  const [mode, setModeState] = useState<RunMode>(readMode);
  const setMode = (next: RunMode): void => {
    setModeState(next);
    window.localStorage.setItem(MODE_KEY, next);
  };
  // How hard the agent thinks. New chat starts on the last level picked for its
  // agent (or Settings' default); each chat then keeps its own, so High in one
  // chat leaves the others as they were.
  const [efforts, setEfforts] =
    useState<Record<string, RunEffort>>(readEfforts);
  const setEffort = (vendor: string, effort: RunEffort | null): void =>
    setEfforts(writeEffort(vendor, effort));
  const [chatEfforts, setChatEfforts] =
    useState<Record<string, RunEffort>>(readChatEfforts);
  const setChatEffort = (chatId: string, effort: RunEffort | null): void =>
    setChatEfforts(writeChatEffort(chatId, effort));
  // The box always names the level that runs, and the run sends that level:
  // picked, else the agent's own setting for the model (composer-options.ts).
  const catalog = useAgentCatalog();
  const effortOf = (
    picked: RunEffort | null,
    vendor: string | null,
    model: string | null,
  ): RunEffort | null =>
    shownEffort(
      picked,
      vendor,
      model,
      catalog.find((entry) => entry.vendor === vendor),
    );
  // The model a run goes with: with none picked, one the account can use when
  // the agent's own setting is not on it (account-models.ts).
  const modelFor = (
    vendor: string | null,
    model: string | null,
  ): string | null =>
    startModel(
      catalog.find((entry) => entry.vendor === vendor),
      model,
    );
  const recent = useMemo(() => recentFolders(threads), [threads]);
  const listedProjects = useListedProjects();
  const [newChoice, setNewChoice] = useState<{
    vendor: string;
    model: string | null;
    folder: string | null;
    /** "In a new worktree": for this new chat only. */
    worktree?: boolean;
    /** The branch that worktree starts from; null: the current commit. */
    base?: string | null;
  }>(() => ({
    // Settings > Chats picks the agent a new chat starts on, and whether it
    // starts in a worktree.
    vendor: defaultAgent(),
    model: null,
    folder: null,
    worktree: worktreeByDefault(),
  }));
  // The account New chat runs each agent on, as last picked there: it goes
  // with the draft's first message (agent-accounts.ts), and the chat keeps it.
  const [newAccounts, setNewAccounts] = useState<Record<string, string>>({});
  const newAccount = newAccounts[newChoice.vendor] ?? DEFAULT_ACCOUNT;
  // The folders a new chat can start in: chats' folders, then the projects
  // the Projects page lists, and the one just picked if it is in neither.
  const folders = useMemo(
    () =>
      newChatFolders(
        recent,
        listedProjects.map((project) => project.path),
        newChoice.folder,
      ),
    [recent, listedProjects, newChoice.folder],
  );
  // "New chat with Codex" (Cmd+K) opens New chat on that agent: `?new&agent=`.
  const askedAgent = startingNew ? params.get("agent") : null;
  useEffect(() => {
    if (askedAgent === null) return;
    setFork(null);
    setNewChoice((choice) => ({ ...choice, ...newChatDefaults(askedAgent) }));
    const next = new URLSearchParams(window.location.search);
    next.delete("agent");
    setParams(next, { replace: true });
  }, [askedAgent, setParams]);
  // Opening New chat applies the mode and effort Settings > Chats picked for
  // its agent; "Last used" (null) keeps what the box had.
  useEffect(() => {
    if (!startingNew) return;
    const pickedMode = defaultMode(newChoice.vendor);
    if (pickedMode) setModeState(pickedMode);
    const pickedEffort = defaultEffort(newChoice.vendor);
    if (pickedEffort) {
      setEfforts((all) => ({ ...all, [newChoice.vendor]: pickedEffort }));
    }
  }, [startingNew, newChoice.vendor]);
  // The model picked for each chat this session; a chat with none starts on
  // its agent's default. A new chat keeps the one its first message went with:
  // dropped when it became a chat, the box named the setting ("Opus" for a
  // chat started on Fable) and the next message went on that.
  const [threadModels, setThreadModels] = useState<
    Readonly<Record<string, string | null>>
  >({});
  const setThreadModel = useCallback(
    ({ id, model }: { id: string; model: string | null }): void =>
      setThreadModels((had) => ({ ...had, [id]: model })),
    [],
  );
  const openModel = open ? (threadModels[open.id] ?? null) : null;
  // Focused on one project, a new chat starts in its newest folder.
  const focusFolder =
    filter.repo === null
      ? null
      : (threads.find(
          (thread) =>
            thread.repo === filter.repo &&
            thread.cwd !== null &&
            folders.includes(thread.cwd),
        )?.cwd ?? null);
  const newFolder = newChoice.folder ?? focusFolder ?? folders[0] ?? null;
  // A new chat gets its id before it is sent; a fresh one after each start.
  const [newId, setNewId] = useState(() => crypto.randomUUID());
  // The draft the New chat page shows now, or null on a chat (and cleared on unmount
  // so leaving /threads never lets a finished draft yank navigation on another page).
  const shownDraft = useRef<string | null>(null);
  shownDraft.current = startingNew ? newId : null;
  useEffect(
    () => () => {
      shownDraft.current = null;
    },
    [],
  );
  const target: RunTarget | null = startingNew
    ? { id: newId, vendor: newChoice.vendor, cwd: newFolder, newChat: true }
    : agentSwitch.target;
  // A switch's first answer ended: the two chats are one now, opened on the new one.
  const switchDone = useRef<
    (sessionId: string | null, sentFrom: string) => boolean
  >(() => false);
  switchDone.current = (sessionId, sentFrom) => {
    const done = agentSwitch.onDone(sessionId, sentFrom);
    if (!done) return false;
    // The chat goes on under the new agent's id, at the level it had.
    const kept = open ? (chatEfforts[open.id] ?? null) : null;
    if (kept && done.sessionId !== open?.id)
      setChatEffort(done.sessionId, kept);
    if (done.isNew && open) rename(done.sessionId, titleOf(open, marks));
    setThreadModel({ id: done.sessionId, model: done.model });
    void untilListed(client, done.sessionId)
      .then(() => readBeforeOpening(client, done.sessionId))
      .then(() => openThread(done.sessionId));
    return true;
  };
  // Hand off and Pick up hear of every answer that ends (use-handoff.ts).
  const handoffDone = useRef<
    (sessionId: string | null, sentFrom: string) => void
  >(() => undefined);
  const onRunDone = useCallback(
    (sessionId: string | null, sentFrom: string) => {
      // A new chat its agent refused at once never gets a file: no stand-in either.
      if (!sessionId) dropSent(sentFrom);
      handoffDone.current(sessionId, sentFrom);
      if (switchDone.current(sessionId, sentFrom)) return;
      const isNewDraft = pendingNewSends.has(sentFrom) || hasSentChat(sentFrom);
      if (!startingNew && !isNewDraft) {
        refreshChat();
        return;
      }
      if (!startingNew) refreshChat();
      // What this New chat's first message went with, by its draft id: a later
      // New chat sent meanwhile has its own, and the one shown now is not touched.
      const draftId = sentFrom;
      if (!sessionId) return;
      const sentWith = pendingNewSends.get(draftId);
      pendingNewSends.delete(draftId);
      // The agent named the chat its own id (Codex does): its stand-in waits for that one.
      if (sessionId !== draftId) listSentAs(draftId, sessionId);
      // The account the first message ran on stays the chat's.
      moveChatAccount(draftId, sessionId);
      // The new chat keeps the level and the model its first message went with.
      if (sentWith?.effort) setChatEffort(sessionId, sentWith.effort);
      if (sentWith?.model)
        setThreadModel({ id: sessionId, model: sentWith.model });
      // A fork keeps the link back, and is named by your words, not by the
      // earlier chat it carries in its first message.
      const forked = sentWith?.fork ?? null;
      if (forked) {
        rememberFork(sessionId, forked.origin);
        rename(sessionId, promptTitle(forked.firstText));
      }
      // A combine keeps which chats it took in, and is named after them.
      if (sentWith?.combine) {
        rememberCombine(sessionId, sentWith.combine);
        rename(sessionId, combinedTitle(sentWith.combine));
      }
      // Still on its New chat page: the fork it used and the worktree choice reset.
      if (shownDraft.current === draftId) {
        setFork(null);
        setNewChoice((choice) => ({
          ...choice,
          worktree: worktreeByDefault(),
        }));
      }
      // The new chat exists now: read the list again, and open it only while
      // you are still on its New chat page. This callback was made when the
      // chat was sent; opening it from another chat yanked you there.
      void untilListed(client, sessionId)
        .then(() => readBeforeOpening(client, sessionId))
        .then(() => {
          forgetDraft(draftId, sessionId);
          if (shownDraft.current !== draftId) return;
          openThread(sessionId);
          setNewId(crypto.randomUUID());
        });
    },
    // openThread reads the current params; it is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
    [startingNew, refreshChat, client, params],
  );
  // Plan mode falls back to Look only on an agent that cannot plan; effort
  // goes only to an agent whose CLI takes a level.
  const runVendor = target?.vendor ?? null;
  // With none picked, the model the box names: the one the chat last ran on. Sent
  // as nothing, Antigravity ran on its own setting (Medium) while the box said High.
  const shownModel =
    openModel ??
    (open
      ? ranOnModel(
          catalog.find((entry) => entry.vendor === open.vendor),
          detail?.usage,
        )
      : null);
  const runModel = modelFor(
    runVendor,
    startingNew
      ? newChoice.model
      : agentSwitch.pending
        ? agentSwitch.pending.model
        : shownModel,
  );
  const { run, send, steer, stop, clear, queue } = useThreadRun(
    target,
    runModeFor(mode, runVendor),
    runModel,
    onRunDone,
    effortOf(
      startingNew
        ? (efforts[newChoice.vendor] ?? null)
        : open
          ? (chatEfforts[open.id] ?? null)
          : null,
      runVendor,
      runModel,
    ),
    chat.dataUpdatedAt,
  );
  draftSent.current = startingNew && run !== null;
  // The limit relay: when the agent runs out, the chat moves to the next one
  // in Settings, Chats, carrying the chat (use-limit-relay.tsx).
  const relayChat = useCallback(
    (vendor: string, text: string): Promise<boolean> => {
      // Codex set to a model its plan lacks starts on one it has, not on the setting.
      const model = modelFor(vendor, null);
      return agentSwitch.relayTo({
        send,
        vendor,
        model,
        effort: effortOf(null, vendor, model),
        mode: runModeFor(mode, vendor),
        text,
      });
    },
    // effortOf reads the catalog; it is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
    [agentSwitch.relayTo, send, mode, catalog],
  );
  // The account the box agent runs on in this chat (agent-accounts.ts).
  const relayChatId = startingNew ? null : (target?.id ?? null);
  const relayVendor = startingNew ? null : (agentSwitch.vendor ?? null);
  const chatAccount = useChatAccount(relayChatId, relayVendor);
  // The relay's first try: the same agent's other account, in the same chat.
  const switchAccount = useCallback(
    (account: string, text: string): Promise<boolean> => {
      if (!relayChatId || !relayVendor) return Promise.resolve(false);
      setChatAccount(relayChatId, relayVendor, account);
      return send(text);
    },
    [relayChatId, relayVendor, send],
  );
  const limitRelay = useLimitRelay({
    chatId: relayChatId,
    vendor: relayVendor,
    account: chatAccount,
    switchAccount,
    usage:
      open && agentSwitch.vendor === open.vendor
        ? (detail?.usage ?? null)
        : null,
    run: startingNew ? null : run,
    stop,
    relay: relayChat,
  });
  // The agent refused the model the answer went with (its plan lacks it): one
  // click sends the same message again on a model the account lists, and the
  // chat keeps that model. A switch the agent never started (the relay's, or
  // one picked in the box) goes again as the switch, carrying the chat.
  const sendAgainWith = (model: string): void => {
    if (!target || !run) return;
    if (startingNew) {
      setNewChoice((choice) => ({ ...choice, model }));
      sendAgainOn(target.id, model);
      return;
    }
    const pending = agentSwitch.pending;
    if (pending && target.newChat) {
      void agentSwitch.relayTo({
        send,
        vendor: pending.vendor,
        model,
        effort: effortOf(
          open ? (chatEfforts[open.id] ?? null) : null,
          pending.vendor,
          model,
        ),
        mode: runModeFor(mode, pending.vendor),
        text: run.prompt,
      });
      return;
    }
    if (open) setThreadModel({ id: open.id, model });
    sendAgainOn(target.id, model);
  };
  const refused =
    run && !run.running && !run.limit && target
      ? refusedRetry(
          run.error,
          run.model ?? null,
          catalog.find((entry) => entry.vendor === target.vendor),
        )
      : null;
  const modelRetry: ModelRetry | null =
    refused && target
      ? {
          agent: agentName(target.vendor),
          model: refused.model,
          to: refused.to,
          onRetry: () => {
            if (refused.to) sendAgainWith(refused.to.id);
          },
        }
      : null;
  // A new chat's first answer ran out: it opens as a chat, where the relay
  // above moves it on (the New chat page has no chat to carry yet).
  const newRanOut =
    startingNew && run !== null && !run.running && run.limit !== undefined;
  useEffect(() => {
    if (newRanOut) openThread(newId);
    // openThread is rebuilt every render; only the run ending matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [newRanOut, newId]);
  const switchVendor = agentSwitch.vendor;
  const switchPick = agentSwitch.pick;
  const relayBack = useMemo(
    () => ({
      current: switchVendor,
      back: (vendor: string) => {
        if (switchPick(vendor, null)) focusReplyBox();
      },
    }),
    [switchVendor, switchPick],
  );
  // "Build this" on a plan card: Edit here, and the agent goes ahead.
  const buildRef = useRef<(threadId: string) => void>(() => undefined);
  buildRef.current = (threadId: string): void => {
    if (target?.id !== threadId || run?.running) return;
    clearPlan(threadId);
    setMode("edits");
    void send(BUILD_WORDS, [], { mode: "edits" });
  };
  useEffect(() => {
    const onBuild = (event: Event): void => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id === "string") buildRef.current(id);
    };
    window.addEventListener(BUILD_PLAN_EVENT, onBuild);
    return () => window.removeEventListener(BUILD_PLAN_EVENT, onBuild);
  }, []);
  // What the box needs beyond the chat view: its draft, the agent and folder
  // for `/` and `@`, and Harbor's own /rule and /clear.
  const ruleFor = useCallback(
    async (folder: string | null, text: string): Promise<boolean> => {
      const name = folder?.split("/").filter(Boolean).pop() ?? null;
      const repo = name
        ? (summary.data?.repos ?? []).find((each) => each.name === name)
        : undefined;
      try {
        const { historyIds, wroteFiles } = await write.mutateAsync({
          type: "add",
          text,
          target: { kind: "harbor", repoId: repo?.id ?? null },
        });
        toast.success("Rule saved", {
          ...MANAGER_TOAST,
          description: `Every agent ${repo ? `in ${repo.name}` : "in every project"} gets it from Harbor on its next prompt.`,
          action:
            historyIds.length > 0
              ? {
                  label: "Undo",
                  onClick: () => void undoAll(historyIds, wroteFiles),
                }
              : undefined,
        });
        return true;
      } catch (failure) {
        managerError(
          "The rule was not saved",
          failure instanceof Error ? failure.message : undefined,
        );
        return false;
      }
    },
    [summary.data, write],
  );
  // The how-tos that reach each box's folder, for `/howto`.
  const openHowTos = useHowTosHere(open?.cwd ?? null, open?.repo ?? null);
  const newHowTos = useHowTosHere(newFolder, null);
  // "Ask Codex" under the newest reply, and `/second` (second-opinion.tsx).
  const secondOpinion = useSecondOpinion({
    open,
    detail,
    vendor: agentSwitch.vendor,
    busy: run?.running ?? false,
    pick: agentSwitch.pick,
  });
  const openHelp: ComposerHelp | null = open
    ? {
        draftKey: open.id,
        onSecond: secondOpinion.onSecond,
        // After a switch is picked, `/` and the memory line follow the new agent.
        vendor: runVendor ?? open.vendor,
        cwd: open.cwd,
        onRule: (text) => ruleFor(open.cwd, text),
        onClear: () => {
          setNewChoice({ vendor: open.vendor, model: null, folder: open.cwd });
          startNewChat();
        },
        usage: detail?.usage ?? null,
        howTos: openHowTos,
      }
    : null;
  const newHelp: ComposerHelp = {
    draftKey: "new",
    vendor: newChoice.vendor,
    cwd: newFolder,
    onRule: (text) => ruleFor(newFolder, text),
    howTos: newHowTos,
  };
  // Only a fresh read of the chat retires a finished live answer, so the run
  // is read through a ref rather than watched.
  const lastRun = useRef(run);
  useEffect(() => {
    lastRun.current = run;
  }, [run]);
  const chatReadAt = chat.dataUpdatedAt;
  const chatRead = chat.isPlaceholderData ? undefined : chat.data;
  useEffect(() => {
    const finished = lastRun.current;
    // A quiet command (`/compact`) leaves nothing in the chat as read, so its
    // line stays until the next message takes its place.
    if (!finished || finished.running || finished.error || finished.quiet) {
      return;
    }
    // Only a read that holds the answer takes its place: Copilot and Cursor
    // write the chat a moment late, and a read before that made the answer
    // vanish and come back (run-retire.ts). A reader that never shows it in a
    // way that check knows still takes over once the answer is long done.
    if (readTakesOver(chatRead, chatReadAt, finished, Date.now())) clear();
  }, [chatReadAt, chatRead, clear]);
  const canSend = Boolean(threadsBridge()?.sendToThread);
  // The agent the box writes to: the chat's own, or one picked for a switch.
  const boxVendor = runVendor ?? open?.vendor ?? "claude";
  const boxAccount = useChatAccount(open?.id ?? null, boxVendor);
  const switching = agentSwitch.pending;
  const composer: ComposerTarget = {
    disabledReason: !open
      ? null
      : !isWritableAgent(boxVendor)
        ? `Writing to ${agentName(boxVendor)} from Harbor comes next. Carry on in ${agentName(boxVendor)}.`
        : !canSend
          ? "Restart Harbor to write to the agent from here."
          : !canWriteTo(open)
            ? "Harbor does not know which folder this chat ran in."
            : null,
    hint:
      switching && agentSwitch.carried ? (
        <>
          {pendingLine(agentSwitch.carried, switching.vendor, switching.back)}{" "}
          <button
            type="button"
            onClick={agentSwitch.cancel}
            className={cn(
              "rounded-sm text-text-secondary underline-offset-2 hover:text-text-primary hover:underline",
              KM_FOCUS,
            )}
          >
            Stay on {agentName(agentSwitch.vendor ?? boxVendor)}
          </button>
        </>
      ) : open?.cwd ? (
        <HarborHereHint folder={open.cwd} vendor={boxVendor} />
      ) : null,
    send: agentSwitch.wrapSend(send),
    steer,
    stop,
    queue,
    imageNote: imageNote(boxVendor),
    vendor: boxVendor,
    runThreadId: target?.id,
    // The box's row; Effort folds into "..." first when narrow, the agent stays.
    controls: open
      ? [
          {
            key: "agent",
            priority: 100,
            pinned: true,
            node: (
              <AgentModelPicker
                vendor={boxVendor}
                model={switching ? switching.model : openModel}
                usage={switching ? null : detail?.usage}
                // Another agent can take over a chat Harbor can write to (switches.ts).
                lockedTo={canSend && canWriteTo(open) ? null : open.vendor}
                onPick={(vendor, model) => {
                  if (agentSwitch.pick(vendor, model)) return;
                  setThreadModel({ id: open.id, model });
                }}
                disabled={run?.running ?? false}
              />
            ),
          },
          {
            // Only with two or more accounts of the box agent (agent-accounts.ts).
            key: "account",
            priority: 90,
            node: (
              <AccountPicker
                vendor={boxVendor}
                account={boxAccount}
                chatId={open.id}
                onPick={(account) =>
                  setChatAccount(open.id, boxVendor, account)
                }
                disabled={run?.running ?? false}
              />
            ),
          },
          {
            key: "effort",
            priority: 20,
            node: (
              <EffortPicker
                vendor={boxVendor}
                effort={effortOf(
                  open ? (chatEfforts[open.id] ?? null) : null,
                  boxVendor,
                  runModel,
                )}
                onEffort={(effort) => {
                  if (open) setChatEffort(open.id, effort);
                }}
                disabled={run?.running ?? false}
              />
            ),
          },
          {
            key: "mode",
            priority: 40,
            node: (
              <ModePicker
                mode={mode}
                onMode={setMode}
                disabled={run?.running ?? false}
                vendor={boxVendor}
              />
            ),
          },
        ]
      : undefined,
  };

  // "Fork from here": a new chat, same agent and folder, carrying this one.
  const forkFromRef = useRef<(message: ThreadMessage) => void>(() => undefined);
  forkFromRef.current = (message: ThreadMessage): void => {
    if (!open) return;
    const next = pendingFork(
      lines,
      message,
      { fromId: open.id, title: titleOf(open, marks) },
      agentName(open.vendor),
    );
    if (!next) return;
    setNewChoice({ vendor: open.vendor, model: openModel, folder: open.cwd });
    startNewChat();
    setFork(next);
  };
  const forkFrom = useCallback(
    (message: ThreadMessage) => forkFromRef.current(message),
    [],
  );

  // "Continue in a copy": the chat runs in Claude Code in another window, so
  // the message it never got goes to a new chat made from it (`--fork-session`),
  // shown as New chat while it answers and opened, linked back, when it ends.
  const copyUnsentRef = useRef<() => void>(() => undefined);
  copyUnsentRef.current = (): void => {
    if (!open || !target || !run?.unsent) return;
    const copyId = crypto.randomUUID();
    const firstText = run.prompt;
    if (!continueInCopy(target.id, copyId)) return;
    pendingNewSends.set(copyId, {
      effort: effortOf(
        efforts[target.vendor] ?? null,
        target.vendor,
        openModel,
      ),
      model: openModel,
      fork: {
        origin: { fromId: open.id, title: titleOf(open, marks) },
        firstText,
      },
    });
    setNewChoice({
      vendor: target.vendor,
      model: openModel,
      folder: target.cwd ?? open.cwd,
    });
    setNewId(copyId);
    startNewChat();
  };
  const copyUnsent = useCallback(() => copyUnsentRef.current(), []);

  // The open chat's actions in ⌘K (palette-thread-actions.tsx).
  const lastMine = useMemo(() => {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (line?.kind === "message" && line.message.role === "user") {
        return line.message;
      }
    }
    return null;
  }, [lines]);
  usePublishThreadCommands(
    open
      ? {
          id: open.id,
          title: titleOf(open, marks),
          vendor: boxVendor,
          cwd: open.cwd ?? null,
          pinned: pinnedIds.has(open.id),
          done: isArchived(open, marks),
          canFork: composer.disabledReason === null && lastMine !== null,
          canSwitch: canSend && canWriteTo(open) && !(run?.running ?? false),
        }
      : null,
    {
      newChat: () => {
        if (!open) return;
        setNewChoice({ vendor: open.vendor, model: null, folder: open.cwd });
        startNewChat();
      },
      rename: () => {
        if (open) {
          window.dispatchEvent(
            new CustomEvent(RENAME_EVENT, { detail: open.id }),
          );
        }
      },
      pin: () => {
        if (open) pin(open.id, !pinnedIds.has(open.id));
      },
      done: () => {
        if (open) archiveThread(open.id, !isArchived(open, marks));
      },
      fork: () => {
        if (lastMine) forkFrom(lastMine);
      },
      switchAgent: (vendor) => {
        // Not while an answer runs, as the agent picker: the switch would ride
        // on a message queued for the agent still answering.
        if (run?.running) return;
        // Back to the chat's own agent cancels a picked switch.
        agentSwitch.pick(vendor, null);
        focusReplyBox();
      },
    },
  );

  // The new chat's first message: into a new worktree when asked, carrying
  // the forked chat when there is one. Later ones queue as usual.
  const sendNew = async (
    text: string,
    images?: DraftImage[],
    options: {
      leftOff?: boolean;
      leftOffExclude?: readonly string[];
      /** What Harbor carried before the words, in place of a fork's (a combine's chats). */
      preface?: string;
      /** The chats a combine took in. */
      combine?: readonly CombineSource[];
    } = {},
  ): Promise<boolean> => {
    if (
      (run !== null && !run.error) ||
      queue ||
      sentNewIds.current.has(newId)
    ) {
      return send(text, images);
    }
    let cwd: string | undefined;
    if (newChoice.worktree && newFolder) {
      const make = threadsBridge()?.createWorktree;
      if (!make) {
        managerError(
          "The worktree was not made",
          "Restart Harbor to get worktrees.",
        );
        return false;
      }
      // The box has emptied and the chat starts once the worktree exists:
      // say so meanwhile, so the words never seem to vanish.
      const making = toast.loading("Making a worktree for this chat");
      try {
        const made = await make({
          cwd: newFolder,
          prompt: text,
          base: newChoice.base ?? null,
        }).finally(() => toast.dismiss(making));
        if (!made.ok) {
          managerError("The worktree was not made", made.error);
          return false;
        }
        cwd = made.path;
      } catch (failure) {
        managerError(
          "The worktree was not made",
          failure instanceof Error ? failure.message : undefined,
        );
        return false;
      }
    }
    const draftId = newId;
    pendingNewSends.set(draftId, {
      effort: effortOf(
        efforts[newChoice.vendor] ?? null,
        newChoice.vendor,
        newChoice.model,
      ),
      model: newChoice.model,
      fork:
        fork && !options.combine
          ? {
              origin: { fromId: fork.fromId, title: fork.title },
              firstText: text,
            }
          : null,
      ...(options.combine ? { combine: options.combine } : {}),
    });
    // The first message reads the draft's account as it goes (accountForSend);
    // when the run ends, the chat it became keeps it (moveChatAccount).
    setChatAccount(draftId, newChoice.vendor, newAccount);
    const taken = await send(text, images, {
      ...(cwd ? { cwd } : {}),
      ...(options.preface
        ? { preface: options.preface }
        : fork
          ? { preface: fork.preface }
          : {}),
      ...(options.leftOff === false ? { leftOff: false } : {}),
      ...(options.leftOffExclude?.length
        ? { leftOffExclude: options.leftOffExclude }
        : {}),
    });
    if (!taken) pendingNewSends.delete(draftId);
    else {
      sentNewIds.current.add(draftId);
      const folder = cwd ?? newFolder;
      const baseFolder = newFolder ?? folder;
      addSentChat({
        thread: sentChatRow({
          id: draftId,
          vendor: newChoice.vendor,
          cwd: folder,
          repo:
            threads.find((thread) => thread.cwd === baseFolder)?.repo ??
            threads.find((thread) => thread.cwd === folder)?.repo ??
            (baseFolder
              ? (baseFolder.split(/[/\\]/).filter(Boolean).pop() ?? null)
              : null),
          text,
        }),
        listedAs: null,
      });
    }
    // Nothing started: the worktree made for it goes again (its branch stays).
    const made = harborWorktreeOf(cwd ?? null);
    if (!taken && made) {
      void threadsBridge()?.removeWorktree?.({ path: made });
    }
    return taken;
  };

  // "Remove worktree": refused while the agent answers; with changes in it,
  // a strip over the chat asks first.
  const [worktreeAsk, setWorktreeAsk] = useState<{
    threadId: string;
    message: string;
  } | null>(null);
  const removeWorktree = async (id: string, force = false): Promise<void> => {
    const thread = threads.find((each) => each.id === id);
    const path = harborWorktreeOf(thread?.cwd ?? null);
    const remove = threadsBridge()?.removeWorktree;
    if (!thread || !path) return;
    if (!remove) {
      managerError(
        "The worktree was not removed",
        "Restart Harbor to get worktrees.",
      );
      return;
    }
    if (running.has(id)) {
      managerError(
        "The worktree was not removed",
        `${agentName(thread.vendor)} is still answering in this chat. Stop it first.`,
      );
      return;
    }
    try {
      const reply = await remove({ path, force });
      if (!reply.ok) {
        if (reply.dirty) {
          openThread(id);
          setWorktreeAsk({ threadId: id, message: reply.error });
          return;
        }
        managerError("The worktree was not removed", reply.error);
        return;
      }
      setWorktreeAsk(null);
      toast.success("Worktree removed", {
        ...MANAGER_TOAST,
        description: reply.branch
          ? `The branch ${reply.branch} is kept, with its commits.`
          : "Its branch is kept, with its commits.",
      });
      refreshChat();
    } catch (failure) {
      managerError(
        "The worktree was not removed",
        failure instanceof Error ? failure.message : undefined,
      );
    }
  };
  removeWorktreeRef.current = (id) => void removeWorktree(id);

  // Hand off in the header, and Pick up on New chat (use-handoff.ts).
  const handoff = useHandoffFlow({
    chat:
      !startingNew && open && target ? { id: target.id, cwd: open.cwd } : null,
    newChat: startingNew
      ? { id: newId, vendor: newChoice.vendor, folder: newFolder }
      : null,
    running: run?.running ?? false,
    send: (text) => (startingNew ? sendNew(text) : send(text)),
    openNewChat: (vendor, folder) => {
      setNewChoice({ vendor, model: null, folder, worktree: false });
      startNewChat();
    },
    fail: managerError,
  });
  handoffDone.current = (sessionId, sentFrom) =>
    handoff.onRunDone(sessionId, sentFrom);

  // Combine under the list: the picked chats into one new chat (use-combine.ts).
  const combineFlow = useCombineFlow({
    newChat: startingNew
      ? { vendor: newChoice.vendor, folder: newFolder }
      : null,
    running: run?.running ?? false,
    titleOf: (thread) => titleOf(thread, marks),
    read: (id) => readWholeChat(client, switchGroups, id),
    openNewChat: (vendor, folder) => {
      setNewChoice({ vendor, model: null, folder, worktree: false });
      startNewChat();
    },
    send: (text, preface, sources) =>
      sendNew(text, undefined, { preface, combine: sources, leftOff: false }),
    fail: managerError,
  });
  const combineAgents = useMemo(
    () =>
      catalog
        .filter((entry) => entry.installed && isWritableAgent(entry.vendor))
        .map((entry) => entry.vendor),
    [catalog],
  );
  const startCombine = combineFlow.combine;
  const listActions = useMemo(
    () => ({
      ...markActions,
      ...(canSend
        ? { combine: { agents: combineAgents, start: startCombine } }
        : {}),
    }),
    [markActions, canSend, combineAgents, startCombine],
  );
  const combinedTo = open ? combinedInto(combineLinks, open.id) : null;
  const combinedThread = combinedTo
    ? (threads.find((thread) => thread.id === combinedTo) ?? null)
    : null;
  const handOffReason =
    composer.disabledReason ??
    (switching
      ? "Send your message to the new agent first, or stay on this one."
      : run?.running
        ? "Hand off when the agent finishes this answer."
        : null);
  const newOrigin = startingNew ? originOfFolder(newFolder, threads) : null;
  const waitingHere = useMemo(
    () => waitingIn(newOrigin, handoffRows.mine, handoffRows.toMe, new Date()),
    [newOrigin, handoffRows.mine, handoffRows.toMe],
  );
  const origin = open ? forkOrigin(open.id) : null;
  const threadBanner = open ? (
    <>
      {worktreeAsk?.threadId === open.id && (
        <div
          role="alert"
          className="flex min-h-9 flex-none items-center gap-2 border-b border-border px-5 py-1.5 text-xs text-text-secondary"
        >
          <span className="min-w-0 flex-1">{worktreeAsk.message}</span>
          <Button
            variant="ghost"
            onClick={() => void removeWorktree(open.id, true)}
            className={cn(
              QUIET_BUTTON,
              "text-destructive hover:text-destructive",
            )}
          >
            Remove anyway
          </Button>
          <Button
            variant="ghost"
            onClick={() => setWorktreeAsk(null)}
            className={QUIET_BUTTON}
          >
            Keep it
          </Button>
        </div>
      )}
      {origin && (
        <div className="flex h-8 flex-none items-center gap-2 border-b border-border px-5 text-xs text-text-tertiary">
          <GitFork aria-hidden className="size-3.5 flex-none" />
          <span className="min-w-0 truncate">
            Forked from{" "}
            <button
              type="button"
              onClick={() => openThread(origin.fromId)}
              className={cn(
                "rounded-sm text-text-secondary underline-offset-2 hover:text-text-primary hover:underline",
                KM_FOCUS,
              )}
            >
              {origin.title}
            </button>
          </span>
        </div>
      )}
      {combinedTo && (
        <div className="flex h-8 flex-none items-center gap-2 border-b border-border px-5 text-xs text-text-tertiary">
          <Combine aria-hidden className="size-3.5 flex-none" />
          <span className="min-w-0 truncate">
            Combined into{" "}
            <button
              type="button"
              onClick={() => openThread(combinedTo)}
              className={cn(
                "rounded-sm text-text-secondary underline-offset-2 hover:text-text-primary hover:underline",
                KM_FOCUS,
              )}
            >
              {combinedThread
                ? titleOf(combinedThread, marks)
                : "the combined chat"}
            </button>
          </span>
        </div>
      )}
    </>
  ) : null;

  // The chat column: the open chat, the new-chat page, or the empty state;
  // `waited` when the last chat was held as long as it may be.
  const drawChat = (waited: boolean): React.ReactNode =>
    open ? (
      <ComposerHelpContext.Provider value={openHelp}>
        {/* The chat, and under it the terminal drawer (Ctrl+`). */}
        <ChatFolderContext.Provider value={open.cwd}>
          <FileViewContext.Provider
            value={(path) => setViewed({ id: open.id, path })}
          >
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <RelayBackContext.Provider value={relayBack}>
                <ThreadView
                  key={open.id}
                  thread={open}
                  reading={
                    chatReading?.state === "reading"
                      ? { ...chatReading, waited }
                      : chatReading
                  }
                  title={titleOf(open, marks)}
                  lines={lines}
                  note={chatNote}
                  live={run}
                  composer={composer}
                  onSaveRule={saveRule}
                  onUndoLearning={detail?.learned ? undoLearning : undefined}
                  denialActions={denialActions}
                  afterReply={secondOpinion.afterReply}
                  opinionFor={secondOpinion.opinionFor}
                  onFork={
                    composer.disabledReason === null ? forkFrom : undefined
                  }
                  onCopyUnsent={
                    canSend && target?.vendor === "claude"
                      ? copyUnsent
                      : undefined
                  }
                  banner={threadBanner}
                  workingIn={workingIn}
                  background={detail?.background ?? []}
                  context={detail?.usage?.context ?? null}
                  limitMeter={limitRelay.meter}
                  limitCard={limitRelay.card}
                  modelRetry={modelRetry}
                  handoffs={openHandoffs}
                  actions={
                    <>
                      <HandOffButton
                        disabledReason={handOffReason}
                        busy={handoff.handingOff?.fromId === target?.id}
                        onHandOff={handoff.handOff}
                      />
                      <TerminalButton
                        threadId={open.id}
                        cwd={here?.cwd ?? open.cwd}
                      />
                    </>
                  }
                  tally={chatTally(
                    open.delivery,
                    detail?.learned,
                    detail?.blocked,
                  )}
                />
              </RelayBackContext.Provider>
              <TerminalDrawer threadId={open.id} cwd={here?.cwd ?? open.cwd} />
            </div>
          </FileViewContext.Provider>
        </ChatFolderContext.Provider>
      </ComposerHelpContext.Provider>
    ) : startingNew ? (
      <ComposerHelpContext.Provider value={newHelp}>
        <NewChatView
          choice={{
            ...newChoice,
            folder: newFolder,
            mode,
            effort: efforts[newChoice.vendor] ?? null,
          }}
          onChoice={(choice) => {
            setNewChoice({
              vendor: choice.vendor,
              model: choice.model,
              folder: choice.folder,
              worktree: choice.worktree,
              base: choice.base ?? null,
            });
            if (choice.mode !== mode) setMode(choice.mode);
            const effort = choice.effort ?? null;
            if (effort !== (efforts[choice.vendor] ?? null)) {
              setEffort(choice.vendor, effort);
            }
          }}
          account={newAccount}
          onAccount={(account) =>
            setNewAccounts((all) => ({ ...all, [newChoice.vendor]: account }))
          }
          folders={folders}
          live={run}
          modelRetry={modelRetry}
          arriving={
            run
              ? null
              : combineFlow.combining
                ? `Combining ${combineFlow.combining.count} chats into ${agentName(combineFlow.combining.vendor)}...`
                : handoff.picking
                  ? `Handing off to ${agentName(handoff.picking.vendor)}...`
                  : null
          }
          threadId={newId}
          disabledReason={
            !canSend
              ? "Restart Harbor to start chats from here."
              : combineFlow.combining
                ? "Harbor is reading the chats to combine. Its first message goes in a moment."
                : newFolder === null
                  ? "Pick a folder for the chat to run in."
                  : null
          }
          send={sendNew}
          stop={stop}
          queue={queue}
          fork={
            fork
              ? {
                  ...fork,
                  onOpen: () => openThread(fork.fromId),
                  onDrop: () => setFork(null),
                }
              : null
          }
          beside={beside}
          waiting={
            fork || combineFlow.combining || waitingHere.length === 0
              ? null
              : { rows: waitingHere, onPickUp: handoff.pickUp }
          }
        />
      </ComposerHelpContext.Provider>
    ) : (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-10 text-center">
        <MessagesSquare
          aria-hidden
          className="size-5 text-text-tertiary"
          strokeWidth={1.5}
        />
        <p className="text-xs leading-5 text-text-tertiary">
          Pick a thread on the left, or start a new one.
        </p>
        <Button
          variant="ghost"
          onClick={startFreshChat}
          className={QUIET_BUTTON}
        >
          <SquarePen aria-hidden className="size-3.5" />
          New chat
        </Button>
      </div>
    );
  // Switching chats, the last one stays until the next is read (held-view.ts).
  const shownChat = useHeldView(
    open ? open.id : startingNew ? `new:${newId}` : null,
    chatReading?.state !== "reading",
    drawChat,
  );
  const heldRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // What is held is a picture of the last chat: nothing in it answers.
    heldRef.current?.toggleAttribute("inert", shownChat.held);
  });

  if (blocked) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <EmptyState
          icon={MessagesSquare}
          title={blocked.title}
          description={blocked.description}
        />
      </>
    );
  }
  if (error) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <LoadError
          what="your threads"
          hint={error instanceof Error ? error.message : undefined}
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      </>
    );
  }
  if (isPending) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <ThreadsSkeleton listWidth={listColumn.width} />
      </>
    );
  }
  if (threads.length === 0) {
    return (
      <>
        <PageBar title={KM_NAMES.threads} />
        <EmptyState
          icon={MessagesSquare}
          title="Your agent chats land here"
          description="Start a chat in any agent Harbor is on. It shows up here with what Harbor sent, stopped and learned in it."
        />
      </>
    );
  }

  return (
    <>
      <PageBar
        title={KM_NAMES.threads}
        sub={threads.length.toLocaleString("en-US")}
        actions={
          // 28px controls, 6px apart: small and tight, as OpenBot's header
          // controls sit (Roei, 2026-12-13).
          <div className="flex items-center gap-1.5">
            <NewChatButton
              folders={folderRows(threads, folders)}
              onNew={startFreshChat}
              onNewIn={startChatIn}
              newDisabled={startingNew && run === null}
            />
            {open && (
              // An icon, not a word: "Memory" is the panel's first tab and
              // the sidebar's page, and a third "Memory" here read as a
              // third place. This button only shows or hides the panel.
              <Button
                variant="outline"
                size="icon-sm"
                aria-pressed={sidePressed}
                aria-label={
                  sidePressed ? "Hide the side panel" : "Show the side panel"
                }
                onClick={toggleSide}
                title={
                  sidePressed
                    ? "Hide the side panel (Cmd+Alt+B)"
                    : "Show the side panel (Cmd+Alt+B)"
                }
                className={cn(
                  sidePressed && "bg-muted text-foreground dark:bg-input/50",
                )}
              >
                <PanelRight aria-hidden />
              </Button>
            )}
          </div>
        }
      />
      <ChatToFixContext.Provider value={chatToFix}>
        <ChatGuardrailsContext.Provider value={chatGuardrails.value}>
          <MotionConfig reducedMotion="user">
            <div className="relative flex min-h-0 flex-1 overflow-hidden border-t border-border">
              <div
                style={{ width: listColumn.width }}
                className="relative flex min-h-0 flex-none flex-col border-r border-border"
              >
                <ResizeHandle
                  edge="right"
                  column={listColumn}
                  limits={LIST_LIMITS}
                  label="Resize the thread list"
                />
                <ThreadList
                  threads={listed}
                  total={threads.length}
                  // A sent new chat's row is the open one while its page shows,
                  // under the id its agent named it once the list reads that.
                  openId={
                    open?.id ??
                    (startingNew ? (newChatIds.get(newId) ?? newId) : null)
                  }
                  rowKeys={draftKeys}
                  onOpen={openThread}
                  onIntent={prefetch.intent}
                  filter={filter}
                  onFilter={setFilter}
                  repos={repos}
                  agents={agents}
                  now={now}
                  running={running}
                  runStarts={runStarts}
                  names={marks.names}
                  pinned={pinnedIds}
                  actions={listActions}
                  needsYou={inbox.reasons}
                  done={inbox.done}
                  doneOpen={doneOpen}
                  onDoneOpen={setDoneOpen}
                  markedUnread={markedUnread}
                  toFix={toFixBySession}
                  elsewhere={elsewhere}
                  onNewIn={startChatIn}
                />
              </div>
              <div
                ref={heldRef}
                aria-busy={shownChat.held || undefined}
                className={cn(
                  "flex min-h-0 min-w-0 flex-1 flex-col transition-opacity duration-fast ease-standard",
                  // Dimmed only once the read is slow: a quick one swaps
                  // one chat for the next with no step between.
                  shownChat.held && "opacity-60 delay-150",
                )}
              >
                {shownChat.view}
              </div>
              {open && wide && (sideDocked || viewing !== null) && (
                <motion.div
                  initial={false}
                  animate={{ width: sideColumn.width }}
                  transition={sideColumn.dragging ? { duration: 0 } : widen}
                  className="relative flex min-h-0 flex-none border-l border-border"
                >
                  <ResizeHandle
                    edge="left"
                    column={sideColumn}
                    limits={SIDE_LIMITS}
                    label="Resize the side panel"
                  />
                  {viewing !== null ? (
                    <FileView
                      path={viewing}
                      folder={open.cwd}
                      onView={(path) => setViewed({ id: open.id, path })}
                      onClose={closeFile}
                      className="min-w-0 flex-1"
                    />
                  ) : (
                    <ThreadSidePanel
                      thread={here ?? open}
                      tab={sideTab}
                      onTab={setSideTab}
                      running={running.has(open.id)}
                      onSendToChat={(text) => sendToChat(open.id, text)}
                      learned={detail ? (detail.learned ?? null) : null}
                      blocked={detail?.blocked ?? []}
                      edited={detail?.edited ?? null}
                      usage={detail?.usage ?? null}
                      prs={detail?.prs ?? null}
                      onUndoLearning={
                        detail?.learned ? undoLearning : undefined
                      }
                      handoffs={openHandoffs}
                      reading={chatReading?.state === "reading"}
                      className="min-w-0 flex-1"
                    />
                  )}
                </motion.div>
              )}
              <AnimatePresence>
                {open && !wide && (memoryOpen || viewing !== null) && (
                  <motion.div
                    key="memory"
                    initial={{ x: "100%", opacity: 0 }}
                    animate={{
                      x: 0,
                      opacity: 1,
                      width:
                        viewing !== null
                          ? FILE_FLOATING_WIDTH
                          : FLOATING_WIDTH[sideTab],
                    }}
                    exit={{ x: "100%", opacity: 0 }}
                    transition={{
                      x: PANEL_SPRING,
                      width: widen,
                      opacity: FADE,
                    }}
                    className="absolute bottom-0 right-0 top-0 z-30 flex max-w-[92%] border-l border-border bg-background shadow-lifted will-change-transform"
                  >
                    {viewing !== null ? (
                      <FileView
                        path={viewing}
                        folder={open.cwd}
                        onView={(path) => setViewed({ id: open.id, path })}
                        onClose={closeFile}
                        className="min-w-0 flex-1 bg-background"
                      />
                    ) : (
                      <ThreadSidePanel
                        thread={here ?? open}
                        tab={sideTab}
                        onTab={setSideTab}
                        running={running.has(open.id)}
                        onSendToChat={(text) => sendToChat(open.id, text)}
                        learned={detail ? (detail.learned ?? null) : null}
                        blocked={detail?.blocked ?? []}
                        edited={detail?.edited ?? null}
                        usage={detail?.usage ?? null}
                        prs={detail?.prs ?? null}
                        onUndoLearning={
                          detail?.learned ? undoLearning : undefined
                        }
                        handoffs={openHandoffs}
                        reading={chatReading?.state === "reading"}
                        className="min-w-0 flex-1"
                        onClose={() => setMemoryOpen(false)}
                      />
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </MotionConfig>
        </ChatGuardrailsContext.Provider>
      </ChatToFixContext.Provider>
      {chatGuardrails.dialog}
      {deleting && (
        <DeleteThreadDialog
          title={titleOf(deleting, marks)}
          agent={agentName(deleting.vendor)}
          open
          onOpenChange={(stay) => {
            if (!stay) setDeleting(null);
          }}
          onDelete={() => deleteThread(deleting)}
        />
      )}
    </>
  );
}
