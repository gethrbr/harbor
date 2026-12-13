/**
 * A project's menu: right-click a project in the sidebar or the Projects list,
 * or use the "..." that shows on hover. Open, Open in <editor>, Show in Finder,
 * Copy path, and "Remove from Harbor...".
 *
 * Removing never deletes anything: Harbor hides the project (`harbor projects
 * hide`, through the Harbor app), so it stops listing, counting and checking
 * it. The agents still read its files, and Settings brings it back. The app
 * scans again at once, so every count drops it. Undo is "Bring it back".
 *
 * Opening a folder, copying its path and hiding it need the desktop app; in a
 * plain browser those items say so, and the confirm still shows the command.
 */
import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toastError } from "@/lib/api/error-toast";
import { copyText } from "@/lib/copy-text";
import { RESTART_HARBOR } from "@/lib/desktop-ipc";
import { showInFileManager } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import { kmKeys } from "./api";
import type {
  HiddenProject,
  ListedProject,
  ProjectBridge,
} from "./connect-project";
import { useEditors } from "./open-file";
import { harborCommand, TerminalLine } from "./terminal-line";
import { projectPath, WHERE_PATHS } from "./where";

/** The bridge's project calls, read at call time so a test can install it. */
function projectBridge(): ProjectBridge | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

/** The project a menu is for. */
export interface MenuProject {
  id: string;
  name: string;
  /** Harbor is on there; undefined when the scan does not say. */
  connected?: boolean;
}

export type ProjectMenuAction =
  | "open"
  | "editor"
  | "finder"
  | "copy"
  | "remove";

export interface ProjectMenuItem {
  action: ProjectMenuAction;
  label: string;
  disabled: boolean;
  /** Why it is off, on hover. */
  hint?: string;
  /** A line above it. */
  separated?: boolean;
}

/** The editor that never opens a folder (desktop `open-path.ts`). */
const LAST_RESORT = "TextEdit";

/**
 * What can run here: a plain `browser` (no desktop app); a desktop app that
 * must be restarted first (`restart`: its preload or its main process is older
 * than this page); `checking` while the app says which calls it answers; `ready`.
 */
export type ProjectsSupport = "browser" | "restart" | "checking" | "ready";

/** The bridge calls the project menu and Settings use. */
const PROJECT_CALLS = [
  "listedProjects",
  "openProject",
  "hideProject",
  "showProject",
  "hiddenProjects",
] as const;

/**
 * What the running main process answers (`capabilities`): its list; `null`
 * while asking; `"unknown"` for a preload with no such call (from before it:
 * its calls are trusted, and a toast still says to restart if one has no
 * handler); `"failed"` when asking failed, so main is older than the call.
 */
export type MainCapabilities = readonly string[] | null | "unknown" | "failed";

/**
 * Whether the project calls work. A reload (Cmd+R) loads a new preload while
 * the main process that started before the update keeps running: the preload
 * has `hideProject`, main has no handler. Only main's own list tells.
 */
export function supportOf(
  bridge: ProjectBridge | null,
  capabilities: MainCapabilities,
): ProjectsSupport {
  if (!bridge) return "browser";
  if (PROJECT_CALLS.some((call) => !bridge[call])) return "restart";
  if (capabilities === "failed") return "restart";
  if (capabilities === null) return "checking";
  if (capabilities === "unknown") return "ready";
  return PROJECT_CALLS.every((call) => capabilities.includes(call))
    ? "ready"
    : "restart";
}

const CAPABILITIES_KEY = ["km", "main-capabilities"] as const;

/** The calls the running Harbor app's main process answers; it cannot change without a restart. */
export function useMainCapabilities(): MainCapabilities {
  const bridge = projectBridge();
  const ask = bridge?.capabilities;
  const { data, isError } = useQuery({
    queryKey: CAPABILITIES_KEY,
    queryFn: async () => (ask ? await ask.call(bridge) : []),
    enabled: Boolean(ask),
    staleTime: Infinity,
    retry: false,
  });
  if (!bridge || !ask) return "unknown";
  if (isError) return "failed";
  return data ?? null;
}

/** `supportOf` this page's bridge and its main process. */
export function useProjectsSupport(): ProjectsSupport {
  return supportOf(projectBridge(), useMainCapabilities());
}

/** Why Remove is off in a plain browser: the confirm shows the line to run instead. */
export const REMOVE_IN_BROWSER =
  "Removing works in the Harbor desktop app. Here, run the line above in a terminal.";
/** Why a folder item is off in a plain browser. */
export const FOLDER_IN_BROWSER = "This works in the Harbor desktop app.";
/** The desktop app is open, but it is older than this page. */
export { RESTART_HARBOR };
/** The app's last scan did not list this project, so its folder is unknown. */
const SCAN_AGAIN =
  "Harbor's last scan did not list this folder. Scan again to get this.";

/** Why the folder items are off, or null when they work. */
function folderReason(
  support: ProjectsSupport,
  hasPath: boolean,
): string | null {
  if (support === "browser") return FOLDER_IN_BROWSER;
  if (support === "restart") return RESTART_HARBOR;
  if (support === "checking") return "";
  return hasPath ? null : SCAN_AGAIN;
}

/**
 * The menu's items, top to bottom. "Open in <editor>" only when the app found
 * a code editor; the desktop-only items say so in a plain browser.
 */
export function projectMenuItems({
  support,
  editor,
  hasPath,
}: {
  /** What the Harbor desktop app can do here. */
  support: ProjectsSupport;
  /** The editor files open in, when the app found one. */
  editor: string | null;
  /** The app knows this project's folder (its last scan listed it). */
  hasPath: boolean;
}): ProjectMenuItem[] {
  const reason = folderReason(support, hasPath);
  // While the app says what it answers, the items wait, with no note.
  const folder =
    reason === null
      ? { disabled: false }
      : reason === ""
        ? { disabled: true }
        : { disabled: true, hint: reason };
  const items: ProjectMenuItem[] = [
    { action: "open", label: "Open", disabled: false },
  ];
  const ready = support === "ready";
  if (!ready || (editor !== null && editor !== LAST_RESORT)) {
    items.push({
      action: "editor",
      label: editor && ready ? `Open in ${editor}` : "Open in editor",
      ...folder,
    });
  }
  items.push(
    { action: "finder", label: showInFileManager(), ...folder },
    { action: "copy", label: "Copy path", ...folder },
    {
      action: "remove",
      label: "Remove from Harbor…",
      disabled: false,
      separated: true,
    },
  );
  return items;
}

/** Why the folder items are off, said once under them; null when they work. */
export function menuNote(items: readonly ProjectMenuItem[]): string | null {
  return items.find((item) => item.hint !== undefined)?.hint ?? null;
}

/** A disabled item still takes the pointer, so its tooltip shows. */
const DISABLED_HOVERS = "data-[disabled]:pointer-events-auto";

/** The muted line under the folder items that says why they are off. */
function MenuNote({ text }: { text: string }): React.ReactElement {
  return (
    <p className="max-w-[240px] px-2 pb-1.5 pt-0.5 text-xs leading-4 text-text-tertiary">
      {text}
    </p>
  );
}

/** What removing means, in the confirm's own words. */
export function removeWords(name: string, connected: boolean): string {
  return (
    `Harbor stops showing ${name}. Nothing in the folder is deleted, and your agents still read its files. ` +
    `Bring it back any time in Settings.${connected ? " Harbor stays on there." : ""}`
  );
}

// Under `kmKeys.all` ("km"), so a scan's refresh reads them again; written out,
// so a page test that mocks `./api` still loads this module.
const LISTED_KEY = ["km", "listed-projects"] as const;
const HIDDEN_KEY = ["km", "hidden-projects"] as const;

/** The folders the app's last scan listed, by project id. Empty in a browser. */
function useListedPaths(enabled: boolean): Map<string, ListedProject> {
  const bridge = projectBridge();
  const { data } = useQuery({
    queryKey: LISTED_KEY,
    queryFn: async () => (await bridge?.listedProjects?.()) ?? [],
    enabled: enabled && Boolean(bridge?.listedProjects),
    staleTime: 30_000,
  });
  return new Map((data ?? []).map((project) => [project.id, project]));
}

/**
 * The hidden projects, read through the app (`harbor projects --json`). The
 * read also tells whether the installed `harbor` knows `projects` at all.
 */
export function useHiddenProjects(enabled: boolean = true): {
  projects: HiddenProject[] | null;
  error: string | null;
  support: ProjectsSupport;
} {
  const bridge = projectBridge();
  const support = useProjectsSupport();
  const { data } = useQuery({
    queryKey: HIDDEN_KEY,
    queryFn: async () =>
      (await bridge?.hiddenProjects?.()) ?? { ok: true as const, projects: [] },
    enabled: enabled && support === "ready",
  });
  if (!data) return { projects: null, error: null, support };
  return data.ok
    ? { projects: data.projects, error: null, support }
    : { projects: null, error: data.error, support };
}

/**
 * Why "Remove from Harbor" is off, in one line, or null when it works: a
 * plain browser, an app to restart, or a `harbor` command to update (the
 * app's own words, from reading the hidden list).
 */
export function removeReason(
  support: ProjectsSupport,
  readError: string | null,
): string | null {
  if (support === "browser") return REMOVE_IN_BROWSER;
  if (support === "restart") return RESTART_HARBOR;
  if (readError !== null && /harbor update/.test(readError)) return readError;
  return null;
}

/** Bring a hidden project back (`harbor projects show`), then refresh every page. */
export function useBringBack(): {
  bringBack: (project: { name: string; path: string }) => Promise<void>;
  busy: string | null;
} {
  const client = useQueryClient();
  const support = useProjectsSupport();
  const [busy, setBusy] = useState<string | null>(null);
  const bringBack = async (project: {
    name: string;
    path: string;
  }): Promise<void> => {
    const show = projectBridge()?.showProject;
    if (!show || support === "restart") {
      toastError(
        `Harbor didn't bring ${project.name} back`,
        support === "restart"
          ? RESTART_HARBOR
          : `Bringing it back works in the Harbor desktop app. Here, run ${harborCommand("projects", "show", project.path)} in a terminal.`,
      );
      return;
    }
    setBusy(project.path);
    try {
      const reply = await show(project.path);
      await client.invalidateQueries({ queryKey: kmKeys.all });
      if (reply.ok) toast.success(`Harbor shows ${project.name} again`);
      else toastError(`Harbor didn't bring ${project.name} back`, reply.error);
    } catch (error) {
      toastError(
        `Harbor didn't bring ${project.name} back`,
        error instanceof Error ? error.message : undefined,
      );
    } finally {
      setBusy(null);
    }
  };
  return { bringBack, busy };
}

/**
 * Hide the project, scan, and offer Undo. Off a page of the project, the
 * person lands on Projects.
 */
function useRemove(
  project: MenuProject,
  path: string | undefined,
): { remove: () => Promise<boolean>; busy: boolean } {
  const client = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { bringBack } = useBringBack();
  const [busy, setBusy] = useState(false);
  const remove = async (): Promise<boolean> => {
    const hide = projectBridge()?.hideProject;
    if (!hide) return false;
    setBusy(true);
    try {
      const reply = await hide(project.id);
      await client.invalidateQueries({ queryKey: kmKeys.all });
      if (!reply.ok) {
        toastError(`Harbor didn't remove ${project.name}`, reply.error);
        return false;
      }
      const here = projectPath(project.id);
      if (
        location.pathname === here ||
        location.pathname.startsWith(`${here}/`)
      ) {
        void navigate(WHERE_PATHS.projects);
      }
      toast.success(`Harbor no longer shows ${project.name}`, {
        description: "Nothing in the folder changed. Settings brings it back.",
        ...(path === undefined
          ? {}
          : {
              action: {
                label: "Undo",
                onClick: () => void bringBack({ name: project.name, path }),
              },
            }),
      });
      return true;
    } catch (error) {
      toastError(
        `Harbor didn't remove ${project.name}`,
        error instanceof Error ? error.message : undefined,
      );
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { remove, busy };
}

/** The confirm: what removing does and does not do, the command, and the one button. */
function RemoveDialog({
  project,
  path,
  open,
  onOpenChange,
}: {
  project: MenuProject;
  path: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.ReactElement {
  const { remove, busy } = useRemove(project, path);
  const hidden = useHiddenProjects(open);
  const reason = removeReason(hidden.support, hidden.error);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* No ring on the whole dialog: only the focused button shows one. */}
      <AlertDialogContent className="focus-visible:outline-none">
        <AlertDialogHeader>
          <AlertDialogTitle>
            Remove {project.name} from Harbor?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {removeWords(project.name, project.connected === true)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <TerminalLine
          stacked
          command={harborCommand("projects", "hide", project.id)}
        />
        {reason !== null && (
          <p
            id={`remove-reason-${project.id}`}
            className="text-xs leading-5 text-text-secondary"
          >
            {reason}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button
            variant="secondary"
            disabled={reason !== null || hidden.support === "checking" || busy}
            aria-busy={busy || undefined}
            aria-describedby={
              reason === null ? undefined : `remove-reason-${project.id}`
            }
            onClick={() => {
              void remove().then((done) => {
                if (done) onOpenChange(false);
              });
            }}
          >
            {busy ? "Removing…" : "Remove from Harbor"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Run a menu item. */
function useMenuActions(
  project: MenuProject,
  path: string | undefined,
  askRemove: () => void,
): (action: ProjectMenuAction) => void {
  const navigate = useNavigate();
  return (action) => {
    const bridge = projectBridge();
    switch (action) {
      case "open":
        void navigate(projectPath(project.id));
        return;
      case "editor":
        bridge?.openProject?.(project.id, "editor");
        return;
      case "finder":
        bridge?.openProject?.(project.id, "finder");
        return;
      case "copy":
        if (path === undefined) return;
        void copyText(path).then(
          () => toast.success("Path copied", { description: path }),
          () => toastError("The path was not copied", path),
        );
        return;
      case "remove":
        askRemove();
        return;
    }
  };
}

/**
 * Wrap a project's row: right-click opens its menu. `children` gets the "..."
 * button to place in the row; it shows on hover and on keyboard focus.
 */
export function ProjectMenu({
  project,
  children,
  buttonClassName,
}: {
  project: MenuProject;
  children: (moreButton: React.ReactElement) => React.ReactElement;
  /** Where the "..." sits in the row. */
  buttonClassName?: string;
}): React.ReactElement {
  const support = useProjectsSupport();
  const [menuOpened, setMenuOpened] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const listed = useListedPaths(menuOpened || confirming);
  const path = listed.get(project.id)?.path;
  const { choice } = useEditors();
  const items = projectMenuItems({
    support,
    editor: choice?.chosen ?? null,
    hasPath: path !== undefined,
  });
  const note = menuNote(items);
  const run = useMenuActions(project, path, () => setConfirming(true));
  const opened = (open: boolean): void => {
    if (open) setMenuOpened(true);
  };

  const moreButton = (
    <DropdownMenu onOpenChange={opened}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`More for ${project.name}`}
          title="More"
          className={cn(
            "grid size-6 flex-none place-items-center rounded-md text-text-tertiary opacity-0 transition-opacity hover:bg-accent hover:text-text-primary focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:opacity-100 group-hover/project:opacity-100",
            buttonClassName,
          )}
        >
          <MoreHorizontal aria-hidden className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[200px]">
        {items.map((item) => [
          item.separated && note !== null ? (
            <MenuNote key="note" text={note} />
          ) : null,
          item.separated ? (
            <DropdownMenuSeparator key={`${item.action}-line`} />
          ) : null,
          <DropdownMenuItem
            key={item.action}
            disabled={item.disabled}
            title={item.hint}
            className={DISABLED_HOVERS}
            onSelect={() => run(item.action)}
          >
            {item.label}
          </DropdownMenuItem>,
        ])}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <>
      <ContextMenu onOpenChange={opened}>
        <ContextMenuTrigger asChild>{children(moreButton)}</ContextMenuTrigger>
        <ContextMenuContent className="min-w-[200px]">
          {items.map((item) => [
            item.separated && note !== null ? (
              <MenuNote key="note" text={note} />
            ) : null,
            item.separated ? (
              <ContextMenuSeparator key={`${item.action}-line`} />
            ) : null,
            <ContextMenuItem
              key={item.action}
              disabled={item.disabled}
              title={item.hint}
              className={DISABLED_HOVERS}
              onSelect={() => run(item.action)}
            >
              {item.label}
            </ContextMenuItem>,
          ])}
        </ContextMenuContent>
      </ContextMenu>
      <RemoveDialog
        project={project}
        path={path}
        open={confirming}
        onOpenChange={setConfirming}
      />
    </>
  );
}
