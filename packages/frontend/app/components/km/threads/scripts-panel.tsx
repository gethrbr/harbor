/**
 * The Scripts tab: the scripts in the chat's folder, grouped as the folder is
 * built. The folder's own package.json first, then each workspace package of a
 * monorepo by name (each run in its own package's folder), then the Makefile's
 * targets. Package scripts run with the package manager the lockfile names.
 *
 * Each script is a 32px row: its name, its command quieter after it (the whole
 * command on hover), how its last run went, and Run or Stop at the right edge.
 * A row that ran opens to its output, streamed as it comes. A dev server's
 * local address shows as a link that opens in the browser, and a finished
 * run's last lines can go to the chat's box for the agent to read. With more
 * than eight scripts, a filter box sits on top. Runs belong to the folder,
 * not the chat: every chat in the same folder sees the same ones.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  type UseQueryResult,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { AnimatePresence, motion } from "framer-motion";
import {
  ExternalLink,
  MessageSquarePlus,
  Play,
  RotateCw,
  Search,
  Square,
  Terminal,
} from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

import { FADE } from "./motion";
import {
  PANEL_ACTION,
  PANEL_X,
  PanelBar,
  PanelEmpty,
  PanelNote,
  ROW,
  ROW_HOVER,
  Section,
  PanelSkeleton,
} from "./panel-frame";
import {
  applyScriptEvent,
  cannotRunScripts,
  durationLabel,
  endWords,
  filterGroups,
  groupScripts,
  listOf,
  outputBlock,
  type ProjectScript,
  type ScriptRun,
  type ScriptsList,
  scriptKey,
  scriptsBridge,
} from "./scripts-model";

export const SCRIPTS_KEY = ["km", "threads", "scripts"] as const;

/** More scripts than this, and a filter box shows. */
export const FILTER_FROM = 8;
/** More scripts than this, and only the folder's own group starts open. */
const OPEN_UP_TO = 24;

/** The folder's scripts and runs, kept up to date by the app's run events. */
export function useProjectScripts(
  cwd: string | null,
): UseQueryResult<ScriptsList> {
  const client = useQueryClient();
  const enabled = cannotRunScripts(cwd) === null;
  const query = useQuery({
    queryKey: [...SCRIPTS_KEY, cwd],
    queryFn: async () => {
      const list = scriptsBridge()?.listScripts;
      if (!list) throw new Error("This copy of the app cannot list scripts.");
      return listOf(await list({ folder: cwd ?? "" }));
    },
    enabled,
    refetchOnWindowFocus: true,
    staleTime: 1_000,
    retry: false,
  });
  useEffect(() => {
    const listen = scriptsBridge()?.onScriptEvent;
    if (!enabled || !listen) return;
    return listen((event) => {
      client.setQueryData<ScriptsList>([...SCRIPTS_KEY, cwd], (list) =>
        list ? applyScriptEvent(list, event) : list,
      );
    });
  }, [client, cwd, enabled]);
  return query;
}

export function ScriptsPanel({
  cwd,
  onSendToChat,
}: {
  /** The chat's folder. */
  cwd: string | null;
  /** Puts words in the chat's box; absent, the button is not shown. */
  onSendToChat?: (text: string) => boolean;
}): React.ReactElement {
  const blocked = cannotRunScripts(cwd);
  const scripts = useProjectScripts(cwd);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  if (blocked)
    return (
      <PanelEmpty icon={Terminal} title="Scripts are not available">
        {blocked}
      </PanelEmpty>
    );
  if (scripts.error instanceof Error && !scripts.data) {
    return (
      <PanelEmpty
        icon={Terminal}
        title="Harbor could not read the scripts"
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void scripts.refetch()}
            disabled={scripts.isRefetching}
            className="h-7 text-xs"
          >
            {scripts.isRefetching ? "Trying again" : "Try again"}
          </Button>
        }
      >
        {scripts.error.message}
      </PanelEmpty>
    );
  }
  const list = scripts.data;
  if (!list) return <PanelSkeleton label="Reading the scripts" />;
  if (list.scripts.length === 0 && list.runs.length === 0) {
    return (
      <PanelEmpty icon={Terminal} title="No scripts here">
        This folder has no package.json scripts and no Makefile targets.
      </PanelEmpty>
    );
  }

  const open = (key: string, on: boolean): void => {
    setOpened((now) => {
      const next = new Set(now);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const run = async (script: ProjectScript): Promise<void> => {
    const start = scriptsBridge()?.runScript;
    if (!start || !cwd) return;
    setFailure(null);
    try {
      const where = script.where ?? "";
      const reply = await start({
        folder: cwd,
        name: script.name,
        source: script.source,
        // Only a workspace package's script names its folder: an older app reads none.
        ...(where === "" ? {} : { where }),
      });
      if (!reply.ok) setFailure(reply.error);
      else open(scriptKey(script), true);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
  };
  const stop = async (runId: string): Promise<void> => {
    try {
      const reply = await scriptsBridge()?.stopScript?.(runId);
      if (reply && !reply.ok && reply.error) setFailure(reply.error);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
  };
  const clear = async (run: ScriptRun): Promise<void> => {
    try {
      const reply = await scriptsBridge()?.clearScriptRun?.(run.runId);
      if (reply && !reply.ok) {
        setFailure(reply.error ?? "Harbor could not clear it.");
        return;
      }
      open(scriptKey(run), false);
      void scripts.refetch();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
  };

  const runOf = new Map(list.runs.map((each) => [scriptKey(each), each]));
  const groups = groupScripts(list);
  const shown = filterGroups(groups, query);
  const filtering = query.trim() !== "";
  const running = list.runs.filter((each) => each.state === "running").length;
  const total = list.scripts.length;

  return (
    <div className="flex flex-col">
      <PanelBar
        actions={
          <button
            type="button"
            aria-label="Read the scripts again"
            title="Read the scripts again"
            onClick={() => void scripts.refetch()}
            disabled={scripts.isRefetching}
            className={cn(PANEL_ACTION, "px-1 text-text-tertiary")}
          >
            <RotateCw aria-hidden />
          </button>
        }
      >
        <span className="flex-none font-medium text-text-primary">
          {total === 1
            ? "1 script"
            : `${total.toLocaleString("en-US")} scripts`}
          {running > 0 && (
            <span className="font-normal text-text-tertiary">
              , {running.toLocaleString("en-US")} running
            </span>
          )}
        </span>
        {list.manager && (
          <span
            className="min-w-0 truncate text-text-tertiary"
            title="The package manager this folder's lockfile names"
          >
            with {list.manager}
          </span>
        )}
      </PanelBar>
      {total > FILTER_FROM && (
        <div className={cn("relative pt-3", PANEL_X)}>
          <Search
            aria-hidden
            className="pointer-events-none absolute left-6 top-[calc(50%+6px)] size-3.5 -translate-y-1/2 text-text-tertiary"
          />
          <Input
            type="search"
            aria-label="Filter scripts"
            placeholder="Filter scripts"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query !== "") {
                event.stopPropagation();
                setQuery("");
              }
            }}
            className="h-7 bg-text-primary/[0.03] pl-7 text-xs shadow-none md:text-xs"
          />
        </div>
      )}
      {failure && (
        <PanelNote
          tone="danger"
          onDismiss={() => setFailure(null)}
          className="pt-3"
        >
          {failure}
        </PanelNote>
      )}
      <div className={cn("flex flex-col pt-2", PANEL_X)}>
        {shown.length === 0 && (
          <p className="py-3 text-xs text-text-tertiary">
            No script matches {`"${query.trim()}"`}.
          </p>
        )}
        {shown.map((group) => (
          <Section
            key={group.id}
            title={group.label}
            count={group.scripts.length}
            hint={group.hint}
            defaultOpen={
              group.id === "" ||
              group.id === "make" ||
              total <= OPEN_UP_TO ||
              groups.length <= 2
            }
            open={filtering ? true : undefined}
          >
            {group.scripts.map((script) => {
              const key = scriptKey(script);
              const last = runOf.get(key) ?? null;
              return (
                <ScriptRow
                  key={key}
                  script={script}
                  run={last}
                  open={last !== null && opened.has(key)}
                  onToggle={() => open(key, !opened.has(key))}
                  onRun={() => void run(script)}
                  onStop={() => last && void stop(last.runId)}
                  onClear={() => last && void clear(last)}
                  onSendToChat={onSendToChat}
                />
              );
            })}
          </Section>
        ))}
      </div>
    </div>
  );
}

const RUN_BUTTON = cn(
  "grid size-6 flex-none place-items-center rounded-md text-text-tertiary transition-colors duration-press hover:bg-accent hover:text-text-primary [&_svg]:size-3.5",
  KM_FOCUS,
);

function ScriptRow({
  script,
  run,
  open,
  onToggle,
  onRun,
  onStop,
  onClear,
  onSendToChat,
}: {
  script: ProjectScript;
  run: ScriptRun | null;
  open: boolean;
  onToggle: () => void;
  onRun: () => void;
  onStop: () => void;
  onClear: () => void;
  onSendToChat?: (text: string) => boolean;
}): React.ReactElement {
  const live = run?.state === "running";
  return (
    <li className="flex flex-col">
      <div className={cn(ROW, ROW_HOVER, "h-8 gap-2 pr-1 text-xs")}>
        <button
          type="button"
          aria-expanded={run ? open : undefined}
          disabled={!run}
          onClick={onToggle}
          title={
            script.command ? `${script.name}: ${script.command}` : script.name
          }
          className={cn(
            "flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md text-left",
            run && "cursor-pointer",
            KM_FOCUS,
          )}
        >
          <span className="w-20 flex-none truncate font-medium text-text-primary">
            {script.name}
          </span>
          {script.command && (
            <span className="min-w-0 flex-1 truncate font-mono text-2xs text-text-tertiary">
              {script.command}
            </span>
          )}
        </button>
        {run && <RunStatus run={run} />}
        {live ? (
          <button
            type="button"
            aria-label={`Stop ${script.name}`}
            title="Stop"
            onClick={onStop}
            className={RUN_BUTTON}
          >
            <Square aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            aria-label={`Run ${script.name}`}
            title={run ? "Run again" : "Run"}
            onClick={onRun}
            className={RUN_BUTTON}
          >
            <Play aria-hidden />
          </button>
        )}
      </div>
      <AnimatePresence initial={false}>
        {open && run && (
          <motion.div
            key="output"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0 } }}
            transition={FADE}
            className="pb-3 pt-1"
          >
            <RunOutput
              key={run.runId}
              run={run}
              onClear={onClear}
              onSendToChat={onSendToChat}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </li>
  );
}

/** Running with its time so far, or how it ended and how long it took. */
function RunStatus({ run }: { run: ScriptRun }): React.ReactElement {
  const live = run.state === "running";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [live]);
  const took = (run.endedAt ?? Math.max(now, run.startedAt)) - run.startedAt;
  const failed = run.state === "failed";
  return (
    <span
      data-state={run.state}
      className="flex flex-none items-center gap-1.5 text-2xs tabular-nums text-text-tertiary"
    >
      {live && (
        <span
          aria-hidden
          className="size-1.5 rounded-full bg-text-secondary motion-safe:animate-pulse"
        />
      )}
      <span className={cn(failed && "text-status-danger")}>
        {endWords(run)}
      </span>
      {!run.error && <span>{durationLabel(took)}</span>}
    </span>
  );
}

/** The run's output, newest at the bottom and followed while you are there. */
function RunOutput({
  run,
  onClear,
  onSendToChat,
}: {
  run: ScriptRun;
  onClear: () => void;
  onSendToChat?: (text: string) => boolean;
}): React.ReactElement {
  const box = useRef<HTMLPreElement>(null);
  const atFoot = useRef(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && atFoot.current) el.scrollTop = el.scrollHeight;
  }, [run.lines.length, run.error]);
  const live = run.state === "running";
  // What became of "Send output to chat": in the box, or refused because the
  // chat's box is locked (nothing is lost: the output stays here).
  const [sent, setSent] = useState<"added" | "locked" | null>(null);
  const text = run.error ?? run.lines.join("\n");
  return (
    <div className="flex flex-col gap-1.5">
      {run.urls.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {run.urls.map((url) => (
            <button
              key={url}
              type="button"
              onClick={() => void scriptsBridge()?.openScriptUrl?.(url)}
              title="Open in the browser"
              className={cn(PANEL_ACTION, "-ml-1.5 font-mono text-2xs")}
            >
              <ExternalLink aria-hidden />
              {url}
            </button>
          ))}
        </div>
      )}
      <pre
        ref={box}
        aria-label={`Output of ${run.commandLine}`}
        onScroll={(event) => {
          const el = event.currentTarget;
          atFoot.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className={cn(
          "quiet-scrollbar max-h-72 min-h-[2.5rem] overflow-auto whitespace-pre-wrap break-all rounded-md bg-text-primary/[0.04] px-2.5 py-2 font-mono text-2xs leading-[1.15rem]",
          run.error ? "text-status-danger" : "text-text-secondary",
          KM_FOCUS,
        )}
      >
        {run.dropped > 0 && (
          <span className="block text-text-tertiary">
            {`${run.dropped.toLocaleString("en-US")} earlier lines not kept`}
          </span>
        )}
        {text === "" ? (
          <span className="text-text-tertiary">
            {live ? "Waiting for output" : "No output"}
          </span>
        ) : (
          text
        )}
      </pre>
      <div className="flex h-6 items-center gap-1">
        <span
          title={run.commandLine}
          className="min-w-0 flex-1 truncate font-mono text-2xs text-text-tertiary"
        >
          {run.commandLine}
        </span>
        {!live && onSendToChat && (
          <button
            type="button"
            onClick={() => {
              setSent(onSendToChat(outputBlock(run)) ? "added" : "locked");
            }}
            title={
              sent === "locked"
                ? "This chat's box is locked, so the output was not added. Open a chat you can write in and try again."
                : undefined
            }
            className={PANEL_ACTION}
          >
            <MessageSquarePlus aria-hidden />
            {sent === "added"
              ? "Added to the box"
              : sent === "locked"
                ? "Box is locked, not added"
                : "Send output to chat"}
          </button>
        )}
        {!live && (
          <button
            type="button"
            onClick={onClear}
            className={cn(PANEL_ACTION, "text-text-tertiary")}
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}
