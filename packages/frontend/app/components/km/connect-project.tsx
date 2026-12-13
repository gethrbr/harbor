/**
 * Harbor on or Harbor off: what a project is to Harbor.
 *
 * A project is a repo on this Mac. Harbor is on there after `harbor bind`
 * (guardrails, recall and learnings work), and off when the scan only reads
 * its files. Agents are "set up" instead (their hooks are in), so the two
 * never share a word. "Add a project" and "Turn Harbor on" both ask the
 * Harbor app to run `harbor bind` in the folder (desktop `projects.ts`), then
 * read the Mac again. In a plain browser there is no app to run it, so the
 * buttons say the desktop app is needed.
 *
 * A scan from an older CLI says nothing about on or off; then no mark shows.
 */
import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { QUIET_BUTTON } from "@/components/km/filter-bar";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/api/error-toast";
import type { KnowledgeSummary } from "@/lib/api/knowledge-contract";
import { KM_NAMES, kmMany } from "@/lib/constants/km-names";
import { cn } from "@/lib/utils";

import { kmKeys, useSummary } from "./api";
import { OPEN_IN_APP } from "./bridge";
import { LockedHint } from "./locked-hint";
import { projectPath } from "./where";

/** A project the app's last scan listed. */
export interface ListedProject {
  id: string;
  name: string;
  path: string;
  /** Its normalized remote, or the key Harbor bound it under: what finds its Space. Absent from an older app. */
  origin?: string;
}

/** How "Add a project" or "Turn Harbor on" ended (desktop `bridge.ts`). */
export type ConnectReply =
  | { ok: true; project: ListedProject }
  | { ok: false; cancelled: true }
  | { ok: false; error: string };

/** A project the person took out of Harbor (`harbor projects hide`); its folder is untouched. */
export interface HiddenProject {
  name: string;
  path: string;
  /** Harbor is still on there: hiding never unbinds. */
  connected: boolean;
  hiddenAt: string;
}

/** How hiding a project, or bringing one back, ended (desktop `bridge.ts`). */
export type ProjectReply = { ok: true } | { ok: false; error: string };

/** The hidden projects, or why they could not be read (desktop `bridge.ts`). */
export type HiddenReply =
  | { ok: true; projects: HiddenProject[] }
  | { ok: false; error: string };

/** The bridge's project calls. An older Harbor app has none, or only some. */
export interface ProjectBridge {
  addProject?(): Promise<ConnectReply>;
  connectProject?(id: string): Promise<ConnectReply>;
  /**
   * `harbor bind --space <spaceId>` in a project's folder: Harbor on there, in that
   * Space, or moved there when it was bound already. `id` is a listed project; null
   * asks for a folder in the picker.
   */
  bindProject?(id: string | null, spaceId: string): Promise<ConnectReply>;
  /** The projects the last scan listed, with their folders. */
  listedProjects?(): Promise<ListedProject[]>;
  /** Open a listed project's folder in the chosen code editor, or in Finder. */
  openProject?(id: string, where: "editor" | "finder"): void;
  /** `harbor projects hide`, by the project's id, then a scan. */
  hideProject?(id: string): Promise<ProjectReply>;
  /** `harbor projects show`, by the folder it was hidden under, then a scan. */
  showProject?(path: string): Promise<ProjectReply>;
  hiddenProjects?(): Promise<HiddenReply>;
  /** The calls the running main process answers; a reloaded page can be newer than it. */
  capabilities?(): Promise<string[]>;
}

/**
 * What turning Harbor on in a project adds, in one line. Shown wherever a
 * project says "Harbor off", so the word never stands alone.
 */
export const HARBOR_ON_ADDS = `Harbor on adds ${kmMany("blocked")} and remembers what your agents learn in this project. Harbor reads its files either way.`;

/** Why turning a project on is refused in a plain browser. */
export const CONNECT_HINT =
  "Turning Harbor on in a project needs the Harbor desktop app. Open it to do this.";

const UPDATE_APP =
  "This Harbor app is too old to turn Harbor on in a project. Update it with harbor update, then open it again.";

/** The bridge with its project calls, read at call time so a test can install it. */
function projectBridge(): ProjectBridge | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

/** Whether Harbor is on in each project, by id; null when the scan does not say. */
export function connectedById(
  repos: KnowledgeSummary["repos"] | undefined,
): Map<string, boolean> | null {
  if (!repos || !repos.some((repo) => repo.connected !== undefined)) {
    return null;
  }
  return new Map(repos.map((repo) => [repo.id, repo.connected === true]));
}

/** `connectedById` of the stored summary. */
export function useConnected(): Map<string, boolean> | null {
  const summary = useSummary();
  return connectedById(summary.data?.repos);
}

/**
 * Run a bridge call that turns Harbor on in a project, then go to it. `busy` while it
 * runs. In a browser or an older app it says why nothing happened.
 */
function useConnectAction(
  call: (bridge: ProjectBridge) => (() => Promise<ConnectReply>) | undefined,
  failTitle: string,
): { run: () => Promise<void>; busy: boolean } {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const run = async (): Promise<void> => {
    const bridge = projectBridge();
    if (!bridge) {
      toastError(OPEN_IN_APP, CONNECT_HINT);
      return;
    }
    const action = call(bridge);
    if (!action) {
      toastError("Update the Harbor app", UPDATE_APP);
      return;
    }
    setBusy(true);
    try {
      const reply = await action();
      if (reply.ok) {
        await client.invalidateQueries({ queryKey: kmKeys.all });
        toast.success(`Harbor is on in ${reply.project.name}`, {
          description: `${KM_NAMES.blocked} and learning now work for every agent here.`,
        });
        void navigate(projectPath(reply.project.id));
      } else if ("error" in reply) {
        toastError(failTitle, reply.error);
      }
    } catch (error) {
      toastError(failTitle, error instanceof Error ? error.message : undefined);
    } finally {
      setBusy(false);
    }
  };
  return { run, busy };
}

/** Pick a folder and turn Harbor on in the project it is in. */
export function useAddProject(): { add: () => Promise<void>; busy: boolean } {
  const { run, busy } = useConnectAction(
    (bridge) => bridge.addProject?.bind(bridge),
    "Harbor didn't add this folder",
  );
  return { add: run, busy };
}

/** The Projects page's button. */
export function AddProjectButton(): React.ReactElement {
  const { add, busy } = useAddProject();
  // In a plain browser it is off and says why on hover, as every write
  // button is (LockedHint): an expected state, not an error to toast.
  const inApp = projectBridge() !== null;
  return (
    <LockedHint locked={!inApp} hint={CONNECT_HINT}>
      {/* The bar's action, drawn as Threads' New chat is. */}
      <Button
        variant="ghost"
        disabled={busy || !inApp}
        aria-busy={busy || undefined}
        onClick={() => void add()}
        className={QUIET_BUTTON}
      >
        {busy ? "Adding…" : "Add a project"}
      </Button>
    </LockedHint>
  );
}

/** The "+" beside Projects in the sidebar. */
export function AddProjectIconButton({
  className,
}: {
  className?: string;
}): React.ReactElement {
  const { add, busy } = useAddProject();
  const inApp = projectBridge() !== null;
  return (
    <button
      type="button"
      aria-label="Add a project"
      title={inApp ? "Add a project" : CONNECT_HINT}
      disabled={busy || !inApp}
      onClick={() => void add()}
      className={cn(
        "grid size-7 flex-none place-items-center rounded-md text-text-tertiary hover:bg-sidebar-accent hover:text-sidebar-foreground disabled:opacity-50",
        className,
      )}
    >
      <Plus aria-hidden className="size-4" />
    </button>
  );
}

/** "Turn Harbor on" on a project where it is off. The one recommended step, so primary. */
export function ConnectButton({
  repoId,
  compact = false,
}: {
  repoId: string;
  /** The smaller size, for a row in a list. */
  compact?: boolean;
}): React.ReactElement {
  const { run, busy } = useConnectAction((bridge) => {
    const connect = bridge.connectProject?.bind(bridge);
    return connect ? () => connect(repoId) : undefined;
  }, "Harbor didn't turn on in this project");
  const inApp = projectBridge() !== null;
  return (
    <LockedHint locked={!inApp} hint={CONNECT_HINT}>
      <Button
        variant="default"
        size="sm"
        disabled={busy || !inApp}
        aria-busy={busy || undefined}
        title={inApp ? HARBOR_ON_ADDS : undefined}
        onClick={() => void run()}
        className={cn(
          "rounded-lg font-medium",
          compact ? "h-7 px-2.5 text-2xs" : "h-8 px-3 text-xs",
        )}
      >
        {busy ? "Turning on…" : "Turn Harbor on"}
      </Button>
    </LockedHint>
  );
}

/**
 * The grey "Harbor off" beside a project's name, wherever it is named, so it
 * never looks as if Harbor works there. Harbor still reads its files, which is
 * why it shows up at all; the hover says what turning it on adds. Nothing
 * when Harbor is on there, or when the scan does not say.
 */
export function NotConnectedWord({
  connected,
  className,
}: {
  connected: boolean | undefined;
  className?: string;
}): React.ReactElement | null {
  if (connected !== false) return null;
  return (
    <span
      title={HARBOR_ON_ADDS}
      className={cn(
        "whitespace-nowrap text-2xs font-normal text-text-tertiary",
        className,
      )}
    >
      Harbor off
    </span>
  );
}

/**
 * "Harbor on" or "Harbor off" as a badge: a green tint when on, a quiet
 * outline when off (decided 2026-12-09: badges, never dots). Nothing when the
 * scan does not say.
 */
export function ConnectionMark({
  connected,
  className,
}: {
  connected: boolean | undefined;
  className?: string;
}): React.ReactElement | null {
  if (connected === undefined) return null;
  return (
    <span
      title={connected ? undefined : HARBOR_ON_ADDS}
      className={cn(
        "inline-flex h-5 flex-none items-center whitespace-nowrap rounded-md px-1.5 text-2xs font-medium",
        connected
          ? "bg-status-success/15 text-status-success"
          : "border border-border text-text-tertiary",
        className,
      )}
    >
      {connected ? "Harbor on" : "Harbor off"}
    </span>
  );
}
