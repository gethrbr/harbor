/**
 * First look, step 4: choose what Harbor looks after.
 *
 * - Every project: the rules and skills agents load everywhere, always on.
 * - Each project the scan listed (ones Claude Code or Codex ran in, and ones
 *   Harbor is on in): Harbor on, or Harbor off with Turn Harbor on (`harbor
 *   bind`, which adds nothing to the project's own files), and a switch that
 *   hides it from Harbor (`harbor projects hide`, its folder untouched).
 * - Add a folder: pick one and turn Harbor on in it.
 *
 * With several Spaces, turning Harbor on needs a terminal to pick the Space: the row
 * says so and gives the line.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Folder, Globe, Plus } from "lucide-react";

import { kmKeys, useKnowledgeItems, useSummary } from "@/components/km/api";
import { CONNECT_HINT } from "@/components/km/connect-project";
import { shortPath } from "@/components/km/hidden-projects";
import {
  RESTART_HARBOR,
  useProjectsSupport,
} from "@/components/km/project-menu";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { toastError } from "@/lib/api/error-toast";
import { kmMany } from "@/lib/constants/km-names";
import { cn } from "@/lib/utils";

import { CARD, Command, Grow, PRESS, Rise, Row } from "./parts";

interface ProjectRow {
  id: string;
  name: string;
  path: string | null;
}

/** The several-Spaces refusal from `harbor bind` (desktop `runBind`). */
const SEVERAL_SPACES = /more than one Space/;

/** Rules, notes and skills agents load in every project: no project, and loaded by an agent. */
export function everywhereCount(
  items: readonly { repoId: string | null; loadedBy: readonly string[] }[],
): number {
  return items.filter((i) => i.repoId === null && i.loadedBy.length > 0).length;
}

/** "12 rules and notes, in ~/code/shop" */
function projectLine(count: number, path: string | null): string {
  const what = `${count.toLocaleString("en-US")} ${count === 1 ? "rule or memory" : "rules and memories"}`;
  return path ? `${what}, in ${shortPath(path)}` : what;
}

export function ProjectsStep({
  onNext,
  onBack,
}: {
  onNext: () => void;
  onBack?: () => void;
}): React.ReactElement {
  const client = useQueryClient();
  const summary = useSummary();
  const items = useKnowledgeItems();
  const support = useProjectsSupport();
  const bridge = typeof window === "undefined" ? undefined : window.harbor;

  // The list is kept as it first showed: hiding a project takes it out of the
  // next scan, and its row must stay so it can be turned back on.
  const [rows, setRows] = useState<ProjectRow[]>([]);
  const [paths, setPaths] = useState<Map<string, string>>(new Map());
  const [connected, setConnected] = useState<Set<string>>(new Set());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [spaceHint, setSpaceHint] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);

  const repos = summary.data?.repos;
  useEffect(() => {
    if (!repos) return;
    setRows((now) => {
      const known = new Set(now.map((r) => r.id));
      // Connected ones first, as they first show; the order then holds.
      const fresh = repos
        .filter((r) => !known.has(r.id))
        .sort(
          (a, b) => Number(b.connected === true) - Number(a.connected === true),
        )
        .map((r) => ({ id: r.id, name: r.name, path: null }));
      return fresh.length > 0 ? [...now, ...fresh] : now;
    });
    setConnected((now) => {
      const next = new Set(now);
      for (const r of repos) if (r.connected) next.add(r.id);
      return next;
    });
  }, [repos]);

  // The folders, from the app's last scan, for the path under each name.
  // Asked again when a row is added. The bridge is read inside, so a new
  // bound function each render never asks again.
  useEffect(() => {
    const app = typeof window === "undefined" ? undefined : window.harbor;
    const listed = app?.listedProjects?.bind(app);
    if (!listed) return;
    let live = true;
    listed()
      .then((list) => {
        if (live) setPaths(new Map(list.map((p) => [p.id, p.path])));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [rows.length]);

  const everywhere = useMemo(
    () => everywhereCount(items.data ?? []),
    [items.data],
  );
  const perProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items.data ?? []) {
      if (item.repoId !== null)
        counts.set(item.repoId, (counts.get(item.repoId) ?? 0) + 1);
    }
    return counts;
  }, [items.data]);

  const mark = (set: Set<string>, id: string, on: boolean): Set<string> => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };

  const connect = async (row: ProjectRow): Promise<boolean> => {
    const call = bridge?.connectProject?.bind(bridge);
    if (!call) {
      toastError("Harbor didn't turn on in this project", CONNECT_HINT);
      return false;
    }
    setBusy((b) => mark(b, row.id, true));
    try {
      const reply = await call(row.id);
      if (reply.ok) {
        setConnected((c) => mark(c, row.id, true));
        setSpaceHint((s) => mark(s, row.id, false));
        await client.invalidateQueries({ queryKey: kmKeys.all });
        return true;
      }
      if ("error" in reply) {
        if (SEVERAL_SPACES.test(reply.error)) {
          setSpaceHint((s) => mark(s, row.id, true));
        } else {
          toastError(`Harbor didn't turn on in ${row.name}`, reply.error);
        }
      }
      return false;
    } catch (error) {
      toastError(
        `Harbor didn't turn on in ${row.name}`,
        error instanceof Error ? error.message : undefined,
      );
      return false;
    } finally {
      setBusy((b) => mark(b, row.id, false));
    }
  };

  const found = rows.filter((r) => !connected.has(r.id) && !hidden.has(r.id));
  const connectAll = async (): Promise<void> => {
    // One at a time: each is a `harbor bind` and a scan.
    for (const row of found) {
      if (!(await connect(row))) break;
    }
  };

  const toggle = async (row: ProjectRow, on: boolean): Promise<void> => {
    const path = paths.get(row.id) ?? row.path;
    const call = on
      ? path && bridge?.showProject?.bind(bridge)
      : bridge?.hideProject?.bind(bridge);
    if (!call) {
      toastError(
        on
          ? `Harbor could not bring ${row.name} back`
          : `Harbor could not hide ${row.name}`,
        support === "browser" ? CONNECT_HINT : RESTART_HARBOR,
      );
      return;
    }
    setBusy((b) => mark(b, row.id, true));
    // The switch moves at once; it goes back if Harbor says no.
    setHidden((h) => mark(h, row.id, !on));
    try {
      const reply = await (on ? call(path!) : call(row.id));
      if (!reply.ok) {
        setHidden((h) => mark(h, row.id, on));
        toastError(
          on
            ? `Harbor could not bring ${row.name} back`
            : `Harbor could not hide ${row.name}`,
          reply.error,
        );
        return;
      }
      if (path)
        setRows((r) => r.map((x) => (x.id === row.id ? { ...x, path } : x)));
      await client.invalidateQueries({ queryKey: kmKeys.all });
    } catch (error) {
      setHidden((h) => mark(h, row.id, on));
      toastError(
        on
          ? `Harbor could not bring ${row.name} back`
          : `Harbor could not hide ${row.name}`,
        error instanceof Error ? error.message : undefined,
      );
    } finally {
      setBusy((b) => mark(b, row.id, false));
    }
  };

  const addFolder = async (): Promise<void> => {
    const call = bridge?.addProject?.bind(bridge);
    if (!call) {
      toastError("Harbor didn't add this folder", CONNECT_HINT);
      return;
    }
    setAdding(true);
    try {
      const reply = await call();
      if (reply.ok) {
        const { id, name, path } = reply.project;
        setRows((r) =>
          r.some((x) => x.id === id) ? r : [...r, { id, name, path }],
        );
        setConnected((c) => mark(c, id, true));
        await client.invalidateQueries({ queryKey: kmKeys.all });
      } else if ("error" in reply) {
        toastError("Harbor didn't add this folder", reply.error);
      }
    } catch (error) {
      toastError(
        "Harbor didn't add this folder",
        error instanceof Error ? error.message : undefined,
      );
    } finally {
      setAdding(false);
    }
  };

  // Fade the list's edges only where more of it is out of sight.
  const scroller = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const measure = (): void => {
    const el = scroller.current;
    if (!el) return;
    setEdges({
      top: el.scrollTop > 2,
      bottom: el.scrollTop + el.clientHeight < el.scrollHeight - 2,
    });
  };
  useEffect(measure, [rows.length]);

  const switchOff = support === "browser" || support === "restart";
  const inApp = Boolean(bridge);
  const fade =
    edges.top && edges.bottom
      ? "[mask-image:linear-gradient(to_bottom,transparent,#000_28px,#000_calc(100%-28px),transparent)]"
      : edges.bottom
        ? "[mask-image:linear-gradient(to_bottom,#000_calc(100%-28px),transparent)]"
        : edges.top
          ? "[mask-image:linear-gradient(to_top,#000_calc(100%-28px),transparent)]"
          : "";

  return (
    <div className="w-[640px] max-w-full">
      <Rise>
        <h1 className="text-2xl font-semibold leading-tight tracking-[-0.012em] text-text-primary">
          Choose what Harbor looks after
        </h1>
      </Rise>
      <Rise>
        <p className="mt-2.5 max-w-[560px] text-sm leading-normal text-text-tertiary">
          Projects you used with Claude Code or Codex, and ones Harbor is
          connected to. Turn one off to hide it from Harbor.
        </p>
      </Rise>
      <Rise>
        <div className={cn(CARD, "mt-[22px]")}>
          <div className="flex items-center gap-3 px-3.5 py-2.5 text-xs text-text-tertiary">
            <span className="min-w-0 flex-1">
              Harbor on adds {kmMany("blocked")}, recall and what agents learn
              in this project. Nothing is added to the project&apos;s own files.
            </span>
            {found.length >= 2 && (
              <Button
                size="sm"
                variant="outline"
                disabled={!inApp || busy.size > 0}
                title={inApp ? undefined : CONNECT_HINT}
                onClick={() => void connectAll()}
                className={`h-7 flex-none rounded-lg px-2.5 text-xs ${PRESS}`}
              >
                Turn Harbor on in all {found.length}
              </Button>
            )}
          </div>
          <ul className="border-t-[0.5px] border-border">
            <Row
              mark={<Globe aria-hidden className="size-4 text-text-tertiary" />}
              title="Every project"
              sub={`${everywhere.toLocaleString("en-US")} rules and skills your agents load in every project`}
              end="Always on"
            />
          </ul>
          <ul
            ref={scroller}
            onScroll={measure}
            className={cn(
              "max-h-[322px] overflow-y-auto border-t-[0.5px] border-border [scrollbar-width:thin]",
              fade,
            )}
          >
            {rows.map((row) => {
              const off = hidden.has(row.id);
              const isConnected = connected.has(row.id);
              const path = paths.get(row.id) ?? row.path;
              return (
                <Row
                  key={row.id}
                  data-project={row.id}
                  muted={off}
                  mark={
                    <Folder aria-hidden className="size-4 text-text-tertiary" />
                  }
                  title={row.name}
                  sub={projectLine(perProject.get(row.id) ?? 0, path)}
                  end={
                    <>
                      {off ? (
                        <span className="text-[11px]">Hidden</span>
                      ) : isConnected ? (
                        <span className="text-xs text-status-success">
                          Harbor on
                        </span>
                      ) : (
                        <>
                          <span className="text-xs">Harbor off</span>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!inApp || busy.has(row.id)}
                            title={inApp ? undefined : CONNECT_HINT}
                            onClick={() => void connect(row)}
                            className={`h-7 rounded-lg px-2.5 text-xs ${PRESS}`}
                          >
                            {busy.has(row.id)
                              ? "Turning on…"
                              : "Turn Harbor on"}
                          </Button>
                        </>
                      )}
                      <Switch
                        checked={!off}
                        disabled={switchOff || busy.has(row.id)}
                        title={
                          support === "browser"
                            ? CONNECT_HINT
                            : support === "restart"
                              ? RESTART_HARBOR
                              : undefined
                        }
                        aria-label={`Show ${row.name} in Harbor`}
                        onCheckedChange={(on) => void toggle(row, on)}
                      />
                    </>
                  }
                >
                  <Grow show={spaceHint.has(row.id) && !off}>
                    <div className="mt-2 grid gap-2 text-xs text-text-secondary">
                      <span>
                        Harbor has more than one Space, so it needs to know
                        which one {row.name} belongs to. Run this in Terminal to
                        pick it:
                      </span>
                      <span>
                        <Command
                          line={`cd ${path ? shortPath(path) : row.name} && harbor bind`}
                        />
                      </span>
                    </div>
                  </Grow>
                </Row>
              );
            })}
            <li className="border-t-[0.5px] border-border first:border-t-0">
              <button
                type="button"
                disabled={!inApp || adding}
                title={inApp ? undefined : CONNECT_HINT}
                onClick={() => void addFolder()}
                className="grid min-h-[46px] w-full grid-cols-[16px_minmax(0,1fr)] items-center gap-x-3 px-3.5 py-2 text-left transition-colors hover:bg-white/[0.03] disabled:opacity-60"
              >
                <Plus aria-hidden className="size-4 text-text-tertiary" />
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium text-text-secondary">
                    {adding ? "Adding…" : "Add a folder"}
                  </span>
                  <span className="mt-0.5 block text-xs text-text-tertiary">
                    A project you have not used with an agent yet
                  </span>
                </span>
              </button>
            </li>
          </ul>
        </div>
      </Rise>
      <Rise>
        <p className="mt-3.5 text-xs text-text-tertiary">
          Hiding changes only what Harbor shows. Turn a project back on any time
          in Projects.
        </p>
      </Rise>
      <Rise className="mt-[22px] flex items-center gap-2">
        <Button data-primary onClick={onNext} className={`h-8 px-3 ${PRESS}`}>
          Continue
        </Button>
        {onBack && (
          <Button
            variant="ghost"
            onClick={onBack}
            className={`h-8 px-3 ${PRESS}`}
          >
            Back
          </Button>
        )}
      </Rise>
    </div>
  );
}
