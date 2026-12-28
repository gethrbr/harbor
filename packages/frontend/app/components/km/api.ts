/**
 * The knowledge manager's reads and its one write path, over `/v1/knowledge`
 * (plan, section 7). Every key starts with `km`, so a new scan can refetch
 * everything at once.
 */
import { useCallback, useRef, type MutableRefObject } from "react";

import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { isAxiosError } from "axios";

import api from "@/lib/api/axios";
import type {
  AgentId,
  AppliedBody,
  AppliedResponse,
  Change,
  CostResponse,
  DecisionBody,
  DecisionResponse,
  EditAppliedResponse,
  Finding,
  FindingOption,
  FindingStatus,
  HistoryEntry,
  ItemEditResponse,
  KnowledgeItemView,
  KnowledgeSummary,
  SkillFileResponse,
  SkillView,
} from "@/lib/api/knowledge-contract";
import { plainIpcText, RESTART_HARBOR } from "@/lib/desktop-ipc";
import { yourComputer } from "@/lib/platform-words";

import { harborBridge } from "./bridge";
import { asSentence, optionWritesFiles } from "./model";

const BASE = "/knowledge";

function params(
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export const kmKeys = {
  all: ["km"] as const,
  items: () => ["km", "items"] as const,
  findings: () => ["km", "findings"] as const,
  cost: (agent: AgentId | null, repoId: string | null) =>
    ["km", "cost", agent, repoId] as const,
  history: () => ["km", "history"] as const,
  summary: () => ["km", "summary"] as const,
  skills: () => ["km", "skills"] as const,
  skillFile: (path: string) => ["km", "skills", "file", path] as const,
};

/** How often First look asks again while this Mac has no scan yet, in a plain browser. */
const SNAPSHOT_POLL_MS = 2000;

/**
 * `GET /summary`. Null when the server has no such route (an older app
 * answers 404), so the screens fall back to what the items show. Any other
 * failure is an error. `untilSnapshot` asks again every two seconds while the
 * server has no scan of this Mac yet (`takenAt` null).
 */
export function useSummary({
  untilSnapshot = false,
}: { untilSnapshot?: boolean } = {}): UseQueryResult<KnowledgeSummary | null> {
  return useQuery({
    refetchInterval: (query) =>
      untilSnapshot && query.state.data?.takenAt === null
        ? SNAPSHOT_POLL_MS
        : false,
    queryKey: kmKeys.summary(),
    queryFn: async () => {
      try {
        const { data } = await api.get<KnowledgeSummary>(`${BASE}/summary`);
        return data;
      } catch (error) {
        if (isAxiosError(error) && error.response?.status === 404) return null;
        throw error;
      }
    },
    retry: false,
  });
}

/** Every rule on this Mac, each with its topic and counts. */
export function useKnowledgeItems(): UseQueryResult<KnowledgeItemView[]> {
  return useQuery({
    queryKey: kmKeys.items(),
    queryFn: async () => {
      const { data } = await api.get<KnowledgeItemView[]>(`${BASE}/items`);
      return data;
    },
  });
}

/** Every finding, open or decided; the screens split them. */
export function useFindings(): UseQueryResult<Finding[]> {
  return useQuery({
    queryKey: kmKeys.findings(),
    queryFn: async () => {
      const { data } = await api.get<Finding[]>(`${BASE}/findings`);
      return data;
    },
  });
}

/** What each helper loads on every prompt, in the server's default project. */
export function useCosts(
  agents: readonly AgentId[],
  enabled = true,
): (CostResponse | undefined)[] {
  return useQueries({
    queries: agents.map((agent) => ({
      queryKey: kmKeys.cost(agent, null),
      queryFn: async (): Promise<CostResponse> => {
        const { data } = await api.get<CostResponse>(`${BASE}/cost`, {
          params: params({ agent }),
        });
        return data;
      },
      enabled,
      retry: false,
    })),
  }).map((result) => result.data);
}

/** What one agent loads on every prompt in one repo. Null picks the server's default. */
export function useCost(
  agent: AgentId | null,
  repoId: string | null,
  enabled = true,
): UseQueryResult<CostResponse> {
  return useQuery({
    queryKey: kmKeys.cost(agent, repoId),
    queryFn: async () => {
      const { data } = await api.get<CostResponse>(`${BASE}/cost`, {
        params: params({
          agent: agent ?? undefined,
          repoId: repoId ?? undefined,
        }),
      });
      return data;
    },
    enabled,
    placeholderData: (prev) => prev,
    // A 404 means "nothing measured", which a retry will not change.
    retry: false,
  });
}

/** Every skill each agent lists, with its use, cost and description. */
export function useSkills(): UseQueryResult<SkillView[]> {
  return useQuery({
    queryKey: kmKeys.skills(),
    queryFn: async () => {
      const { data } = await api.get<SkillView[]>(`${BASE}/skills`);
      return data;
    },
  });
}

/**
 * One skill's whole SKILL.md, as the last scan read it. Off for a skill with
 * no file (`path` null). A 404 means the scan has no text for it: no retry.
 */
export function useSkillFile(
  path: string | null,
): UseQueryResult<SkillFileResponse> {
  return useQuery({
    queryKey: kmKeys.skillFile(path ?? ""),
    queryFn: async () => {
      const { data } = await api.get<SkillFileResponse>(`${BASE}/skills/file`, {
        params: { path: path ?? "" },
      });
      return data;
    },
    enabled: path !== null,
    retry: false,
  });
}

export function useHistory(): UseQueryResult<HistoryEntry[]> {
  return useQuery({
    queryKey: kmKeys.history(),
    queryFn: async () => {
      const { data } = await api.get<HistoryEntry[]>(`${BASE}/history`);
      return data;
    },
  });
}

/** Why a decision did not go through, in words a person can act on. */
export class DecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionError";
  }
}

/**
 * The person chose Cancel in the Harbor app's diff dialog. Nothing was
 * written and Harbor took its side back; the screens show no error for it.
 */
export class CancelledError extends DecisionError {
  constructor() {
    super("Nothing was changed: you chose Cancel.");
    this.name = "CancelledError";
  }
}

/** What the Harbor app answered: the `/applied` body, and whether it was a Cancel. */
export interface AppAnswer extends AppliedBody {
  cancelled?: true;
}

export interface DecisionOutcome {
  findingId: string;
  status: AppliedResponse["status"];
  historyId: string | null;
  /** Whether the Harbor app wrote files, so undo knows it needs the app too. */
  wroteFiles: boolean;
}

/**
 * Apply one choice, end to end (plan, section 6):
 *
 * 1. `POST /decision`: the server applies the Harbor-side changes and answers
 *    the file changes.
 * 2. The Harbor app writes those files, after showing the diff.
 * 3. `POST /applied`: the server marks it done and writes History.
 *
 * A choice that writes files is refused before step 1 when there is no
 * bridge, so the Harbor side is never changed with the files left behind.
 */
export async function applyDecision(
  finding: Finding,
  option: FindingOption,
  itemIds?: string[],
): Promise<DecisionOutcome> {
  const bridge = harborBridge();
  if (optionWritesFiles(option) && !bridge) {
    throw new DecisionError(NEEDS_APP);
  }
  const id = encodeURIComponent(finding.id);
  const decisionBody: DecisionBody = itemIds
    ? { optionId: option.id, itemIds }
    : { optionId: option.id };
  const { data: decision } = await api.post<DecisionResponse>(
    `${BASE}/findings/${id}/decision`,
    decisionBody,
  );
  const files: Change[] = decision.changes;
  const { applied, body } = await writeFinding(finding.id, files);
  if (!body.ok) {
    throw notWritten(
      "The files were not changed.",
      body,
      "Nothing else changed in them; try again, or pick another choice.",
    );
  }
  return {
    findingId: finding.id,
    status: applied.status,
    historyId: applied.historyId,
    wroteFiles: files.length > 0,
  };
}

const NEEDS_APP =
  "Changing files needs the Harbor desktop app. Open it to do this.";

/**
 * A To fix choice's files, written and reported by the Harbor app itself
 * (`applyFinding`), so a reload or a click away between the write and its
 * report never leaves a changed file with no Changes row and no Undo. The page
 * reports only what the app could not: Harbor unreachable from the app, or an
 * app older than this page (then the old page-side path, `writeThroughApp`).
 */
async function writeFinding(
  findingId: string,
  files: Change[],
): Promise<{ applied: AppliedResponse; body: AppAnswer }> {
  const appliedUrl = `${BASE}/findings/${encodeURIComponent(findingId)}/applied`;
  const applyFinding = harborBridge()?.applyFinding;
  if (files.length === 0 || !applyFinding) {
    return writeThroughApp<AppliedResponse>(appliedUrl, files);
  }
  let reply: Awaited<ReturnType<typeof applyFinding>>;
  try {
    reply = await applyFinding(findingId, files);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    // The running app predates this call, so nothing was written: the old path.
    if (plainIpcText(message) === RESTART_HARBOR) {
      return writeThroughApp<AppliedResponse>(appliedUrl, files);
    }
    // Whether the files changed is not known here; the app settles it on its
    // next start, so nothing is reported from the page.
    throw new DecisionError(
      `The Harbor app stopped answering (${message || "it gave no reason"}). Restart Harbor; it reports what it wrote when it opens again.`,
    );
  }
  const body: AppAnswer = reply.cancelled
    ? { ok: reply.ok, error: reply.error, cancelled: true }
    : reply.error === undefined
      ? { ok: reply.ok }
      : { ok: reply.ok, error: reply.error };
  if (reply.applied) return { applied: reply.applied, body };
  // The app wrote but could not reach Harbor: the page tells it instead.
  const { data } = await api.post<AppliedResponse>(appliedUrl, reportOf(body));
  return { applied: data, body };
}

/**
 * The one way a write reaches this Mac, for every write path. The Harbor app
 * writes `changes` (after showing the diff), then `appliedUrl` hears how it
 * went, every time: the app saying no, being closed, or throwing all count as
 * a failed write, so the server takes its own side back and the two never
 * part. Nothing is asked of the app when there are no changes for it.
 */
export async function writeThroughApp<T>(
  appliedUrl: string,
  changes: Change[],
): Promise<{ applied: T; body: AppAnswer }> {
  const body = await askApp(changes);
  const { data } = await api.post<T>(appliedUrl, reportOf(body));
  return { applied: data, body };
}

/** The `/applied` body: the server hears a Cancel as a plain "not written". */
export function reportOf(answer: AppAnswer): AppliedBody {
  return answer.error === undefined
    ? { ok: answer.ok }
    : { ok: answer.ok, error: answer.error };
}

/** What happened, why (one sentence, whatever the app's own punctuation), and what to do next. */
function notWritten(
  what: string,
  body: AppAnswer,
  next: string,
): DecisionError {
  if (body.cancelled) return new CancelledError();
  const why = asSentence(shortHome(body.error ?? ""));
  // "Try again" does not help a file Harbor will never write (read-only, a
  // link elsewhere, too big): the reason already says the way out.
  const lasting = LASTING_REFUSAL.test(why);
  return new DecisionError(
    [what, why, lasting ? "" : next].filter(Boolean).join(" "),
  );
}

/** Why the app refused a file for good, as `apply.ts` words it. */
const LASTING_REFUSAL =
  /is read-only|is not a plain file|larger than a rules file|points somewhere else/;

/** A path from the home folder: "~/code/shop-api/CLAUDE.md", not "/Users/dev/...". */
function shortHome(text: string): string {
  return text.replace(/\/(?:Users|home)\/[^/\s]+\//g, "~/");
}

/**
 * The Harbor app's half of `writeThroughApp`: it shows the diff and writes,
 * and the answer is what `/applied` must hear. Never throws.
 */
export async function askApp(changes: Change[]): Promise<AppAnswer> {
  if (changes.length === 0) return { ok: true };
  const bridge = harborBridge();
  if (!bridge) {
    return {
      ok: false,
      error: `Only the Harbor app can change files on ${yourComputer()}, and it is not open`,
    };
  }
  try {
    const written = await bridge.applyChanges(changes);
    if (written.ok) return { ok: true };
    const error = written.error ?? "The Harbor app said no";
    return written.cancelled
      ? { ok: false, error, cancelled: true }
      : { ok: false, error };
  } catch (error) {
    return {
      ok: false,
      error: `The Harbor app stopped answering (${error instanceof Error && error.message ? error.message : "it gave no reason"})`,
    };
  }
}

/**
 * Save a rule's new wording (`PATCH /items/:id`). A Harbor rule is changed by
 * the server. A rule in a file comes back as a file edit: the Harbor app
 * writes it, then `POST /items/edits/:editId/applied` reports how it went, so
 * the edit lands in History with its undo. Refused up front, before anything
 * is asked of the server, when the file needs the app and the app is absent.
 */
export function saveItemText(
  item: KnowledgeItemView,
  text: string,
  /** The same rule's other copies: one change writes them all, with one Undo. */
  also: readonly KnowledgeItemView[] = [],
): Promise<{ historyId: string | null }> {
  // Harbor builds a file edit from the file text it last heard of, and hears a
  // save's text only from its report. A second save sent before the first
  // reported was built on the file as it was before the first, and the app
  // refused it as out of date. So saves go one after another, each after the
  // last one's report, whichever pane they come from.
  const run = savesInOrder.then(() => saveNow(item, text, also));
  savesInOrder = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** The last save asked for; the next one starts when it has settled, either way. */
let savesInOrder: Promise<void> = Promise.resolve();

async function saveNow(
  item: KnowledgeItemView,
  text: string,
  also: readonly KnowledgeItemView[],
): Promise<{ historyId: string | null }> {
  const bridge = harborBridge();
  if ([item, ...also].some((i) => i.source.kind !== "harbor") && !bridge) {
    throw new DecisionError(NEEDS_APP);
  }
  const { data: edit } = await api.patch<ItemEditResponse>(
    `${BASE}/items/${encodeURIComponent(item.id)}`,
    also.length > 0 ? { text, alsoIds: also.map((i) => i.id) } : { text },
  );
  if (edit.editId === null) return { historyId: edit.historyId };
  const { applied, body } = await writeThroughApp<EditAppliedResponse>(
    `${BASE}/items/edits/${encodeURIComponent(edit.editId)}/applied`,
    edit.changes,
  );
  if (!body.ok) {
    throw notWritten(
      also.length > 0 ? "No file was changed." : "The file was not changed.",
      body,
      "The rule still reads as before; try again.",
    );
  }
  return { historyId: applied.historyId };
}

/**
 * A write that asks once: a second `mutate` while one is in flight is dropped.
 * The flag is set before the request leaves, because `isPending` only arrives
 * a render later, too late for a double click or a held key. Every write
 * mutation here goes through it.
 */
function useOneAtATime<TData, TVariables>(
  mutation: UseMutationResult<TData, Error, TVariables>,
  busy: MutableRefObject<boolean>,
): UseMutationResult<TData, Error, TVariables> {
  const { mutate: run } = mutation;
  const mutate = useCallback<typeof run>(
    (variables, options) => {
      if (busy.current) return;
      busy.current = true;
      run(variables, options);
    },
    [run, busy],
  );
  return { ...mutation, mutate };
}

/** `saveItemText` as a mutation; the rules and History refetch after it. */
export function useSaveItemText(): UseMutationResult<
  { historyId: string | null },
  Error,
  { item: KnowledgeItemView; text: string }
> {
  const client = useQueryClient();
  const busy = useRef(false);
  const mutation = useMutation({
    mutationFn: ({ item, text }: { item: KnowledgeItemView; text: string }) =>
      saveItemText(item, text),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: kmKeys.items() });
      void client.invalidateQueries({ queryKey: kmKeys.history() });
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  return useOneAtATime(mutation, busy);
}

interface ApplyVariables {
  finding: Finding;
  option: FindingOption;
  itemIds?: string[];
}

/** `POST /findings/:id/skip`: Skip, or its Undo with `skipped: false`. */
export interface SkipVariables {
  findingId: string;
  skipped: boolean;
}

/**
 * Skip takes a card off the To fix list on the server, so it stays off after
 * a reload or a rescan; Undo puts it back. The list changes at once, and
 * goes back if the server says no.
 */
export function useSkipFinding(): UseMutationResult<
  { status: FindingStatus },
  Error,
  SkipVariables,
  { before: Finding[] | undefined }
> {
  const client = useQueryClient();
  const setStatus = (findingId: string, status: FindingStatus): void => {
    client.setQueryData<Finding[]>(kmKeys.findings(), (all) =>
      all?.map((f) => (f.id === findingId ? { ...f, status } : f)),
    );
  };
  return useMutation({
    mutationFn: async ({ findingId, skipped }: SkipVariables) => {
      const { data } = await api.post<{ status: FindingStatus }>(
        `${BASE}/findings/${encodeURIComponent(findingId)}/skip`,
        { skipped },
      );
      return data;
    },
    onMutate: async ({ findingId, skipped }) => {
      await client.cancelQueries({ queryKey: kmKeys.findings() });
      const before = client.getQueryData<Finding[]>(kmKeys.findings());
      setStatus(findingId, skipped ? "skipped" : "open");
      return { before };
    },
    onError: (_error, _vars, context) => {
      if (context?.before)
        client.setQueryData(kmKeys.findings(), context.before);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: kmKeys.findings() });
      // Home's "N things need you" reads the summary, not the list.
      void client.invalidateQueries({ queryKey: kmKeys.summary() });
    },
  });
}

/** `applyDecision` as a mutation; History refetches after each one. */
export function useApplyDecision(): UseMutationResult<
  DecisionOutcome,
  Error,
  ApplyVariables
> {
  const client = useQueryClient();
  const busy = useRef(false);
  const mutation = useMutation({
    mutationFn: ({ finding, option, itemIds }: ApplyVariables) =>
      applyDecision(finding, option, itemIds),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: kmKeys.history() });
      // A skill setting the app wrote shows on the Skills screen's switches.
      void client.invalidateQueries({ queryKey: kmKeys.skills() });
      void client.invalidateQueries({ queryKey: kmKeys.summary() });
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  return useOneAtATime(mutation, busy);
}
