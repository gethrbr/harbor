/**
 * How Harbor is set up for one chat's folder and agent, so memory works there:
 * the project (Harbor on or off, or not added yet), the Space its memory goes
 * to, Harbor paused or on in the project, and whether the chat's agent is
 * connected (its hooks and Harbor's tools). Every answer is the CLI's own,
 * through the desktop app: `harbor status` in the folder (`folderSetup`),
 * `harbor bind` (`connectProject`, `addProject`), `harbor on` / `harbor off`
 * (`setHarborHere`), the `init` `harbor update` re-runs (`connectAgent`, or
 * `runUpdate` when the fix is an update), and the Spaces page's own move.
 */
import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { kmKeys, useSummary } from "@/components/km/api";
import type { ListedProject } from "@/components/km/connect-project";
import { isChatOnlyAgent } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { useMainCapabilities } from "@/components/km/project-menu";
import { AGENT_LABELS } from "@/components/km/setup-checks";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { toastError } from "@/lib/api/error-toast";
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import { useMoveRepo, useRepoBindings } from "@/lib/api/repo-bindings";
import { cn } from "@/lib/utils";

import { Property } from "./memory-card";
import { agentName } from "./model";
import { bindingFor } from "./work-here";

/** One line of `harbor status --json` (desktop `folder-setup.ts`). */
export interface FolderCheck {
  label: string;
  state: "ok" | "warn" | "fail" | "unknown" | "paused";
  detail: string;
  fix?: string;
}

export type FolderSetupReply =
  | { ok: true; checks: FolderCheck[]; guardOn: boolean }
  | { ok: false; error: string };

export type HarborHereReply =
  | { ok: true; on: boolean }
  | { ok: false; error: string };

export type ConnectAgentReply = { ok: true } | { ok: false; error: string };

/** The bridge calls this file uses; an older app has none of the new ones. */
export interface HereBridge {
  folderSetup?(folder: string): Promise<FolderSetupReply>;
  setHarborHere?(folder: string, on: boolean): Promise<HarborHereReply>;
  connectAgent?(vendor: string): Promise<ConnectAgentReply>;
}

/** The bridge, read at call time so a test can install one. */
function hereBridge(): NonNullable<Window["harbor"]> | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

// Under kmKeys.all (`["km"]`), written out so a test mocking the api module still loads this one.
export const FOLDER_SETUP_KEY = ["km", "folder-setup"] as const;
const LISTED_KEY = ["km", "listed-projects"] as const;
const NO_PROJECTS: readonly ListedProject[] = [];

/**
 * The projects the app's last scan listed, with their folders: the ones the
 * Projects page shows. Under `["km"]`, so a scan or "Add a project" reads them
 * again. Empty in a browser.
 */
export function useListedProjects(): readonly ListedProject[] {
  const listed = useQuery({
    queryKey: LISTED_KEY,
    queryFn: async () => {
      const list = hereBridge()?.listedProjects;
      return list ? await list() : [];
    },
    enabled: Boolean(hereBridge()?.listedProjects),
  });
  return listed.data ?? NO_PROJECTS;
}

/** The listed project a folder is in: the one whose folder is it, or holds it, deepest first. */
export function projectForFolder(
  folder: string | null,
  listed: readonly ListedProject[],
): ListedProject | null {
  if (!folder) return null;
  const inside = listed.filter(
    (project) =>
      folder === project.path || folder.startsWith(`${project.path}/`),
  );
  return inside.sort((a, b) => b.path.length - a.path.length)[0] ?? null;
}

/**
 * Whether an agent is connected to Harbor, by `harbor status`'s line for it.
 * `none`: Harbor has no way into this agent yet (a chat-only agent with no
 * line in `harbor status`), so no fix can connect it.
 */
export type AgentLink =
  | { state: "connected" }
  | { state: "off"; detail: string; fix: string | null }
  | { state: "none" }
  | { state: "unknown" };

/**
 * What a chat-only agent's chats miss, said plainly wherever Harbor would
 * otherwise say nothing and so seem to be there.
 */
export function notInAgent(agent: string): string {
  return `Harbor isn't in ${agent} yet: its chats get none of your Harbor rules or guardrails, and Harbor learns nothing from them.`;
}

/**
 * `harbor status`'s line for each chat-only agent Harbor can wire: Antigravity
 * CLI's hooks and MCP entry (`harbor init --antigravity`).
 */
const CHAT_AGENT_LABELS: Readonly<Record<string, readonly string[]>> = {
  antigravity: ["Antigravity"],
};

export function agentLink(
  checks: readonly FolderCheck[] | null,
  vendor: string,
): AgentLink {
  const labels =
    AGENT_LABELS.find((agent) => agent.agent === vendor)?.labels ??
    CHAT_AGENT_LABELS[vendor];
  // A chat agent Harbor cannot wire gets no hook and no tools: saying nothing
  // would let its chat look like it had your rules.
  if (!labels && isChatOnlyAgent(vendor)) return { state: "none" };
  const check = labels
    ? checks?.find((line) => labels.includes(line.label))
    : undefined;
  if (!checks || !labels) return { state: "unknown" };
  // status prints no line for an agent that is neither found nor set up.
  if (!check) return { state: "off", detail: "not set up", fix: null };
  if (check.state === "warn" || check.state === "fail") {
    return { state: "off", detail: check.detail, fix: check.fix ?? null };
  }
  return { state: "connected" };
}

/** Harbor is bound to this folder's repo, by `harbor status`'s Repo line; null when unknown. */
export function repoBound(
  checks: readonly FolderCheck[] | null,
): boolean | null {
  const line = checks?.find((check) => check.label === "Repo");
  if (!line) return null;
  if (line.state === "ok") return true;
  if (line.state === "fail" || line.state === "warn") return false;
  return null;
}

/** Harbor on (true) or paused (false) in the folder's project, by the Recording line; null when unknown. */
export function recordingOn(
  checks: readonly FolderCheck[] | null,
): boolean | null {
  const line = checks?.find((check) => check.label === "Recording");
  if (!line) return null;
  if (line.state === "ok") return true;
  if (line.state === "paused") return false;
  return null;
}

/** "~/shop" for a folder in the home folder. */
export function shortFolder(folder: string): string {
  return folder.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

export interface HarborHere {
  /** The app can answer; false in a browser or an older app. */
  supported: boolean;
  project: ListedProject | null;
  /** Harbor is on in the project (`harbor bind` ran); undefined when unknown. */
  connected: boolean | undefined;
  checks: FolderCheck[] | null;
  guardOn: boolean | null;
  link: AgentLink;
  recording: boolean | null;
  busy: "project" | "toggle" | "agent" | null;
  addProject: () => Promise<void>;
  setOn: (on: boolean) => Promise<void>;
  fixAgent: () => Promise<void>;
}

/** Everything the panel and the box's foot say about Harbor in a chat's folder, and the fixes. */
export function useHarborHere(
  folder: string | null,
  vendor: string,
): HarborHere {
  const client = useQueryClient();
  const bridge = hereBridge();
  const capabilities = useMainCapabilities();
  const supported =
    Boolean(bridge?.folderSetup) &&
    !(Array.isArray(capabilities) && !capabilities.includes("folderSetup"));
  const summary = useSummary();
  const listed = useListedProjects();
  const setup = useQuery({
    queryKey: [...FOLDER_SETUP_KEY, folder],
    queryFn: async (): Promise<FolderSetupReply> => {
      const read = hereBridge()?.folderSetup;
      if (!read || !folder) return { ok: false, error: "" };
      return read(folder);
    },
    enabled: supported && Boolean(folder),
    staleTime: 30_000,
  });
  const [busy, setBusy] = useState<HarborHere["busy"]>(null);
  const project = projectForFolder(folder, listed);
  const repo = project
    ? summary.data?.repos.find((each) => each.id === project.id)
    : undefined;
  const checks = setup.data?.ok ? setup.data.checks : null;
  const agent = agentName(vendor);

  const recheck = async (): Promise<FolderSetupReply | undefined> => {
    const key = [...FOLDER_SETUP_KEY, folder];
    const read = hereBridge()?.folderSetup;
    await client.invalidateQueries({
      queryKey: FOLDER_SETUP_KEY,
      refetchType: "none",
    });
    if (read && folder) {
      // Fetch once even if this folder's query became inactive while the user switched chats.
      return client.fetchQuery({
        queryKey: key,
        queryFn: () => read(folder),
        staleTime: 0,
      });
    }
    await client.refetchQueries({ queryKey: FOLDER_SETUP_KEY });
    return client.getQueryData<FolderSetupReply>(key);
  };

  const addProject = async (): Promise<void> => {
    const live = hereBridge();
    if (!live || busy) return;
    const connect = project
      ? live.connectProject && (() => live.connectProject!(project.id))
      : live.addProject && (() => live.addProject!());
    if (!connect) {
      toastError(
        "Restart Harbor",
        "This copy of the app cannot add a project.",
      );
      return;
    }
    setBusy("project");
    try {
      const reply = await connect();
      if (reply.ok) {
        await Promise.all([
          client.invalidateQueries({ queryKey: kmKeys.all }),
          client.invalidateQueries({ queryKey: ["repo-bindings"] }),
        ]);
        toast.success(`Harbor is on in ${reply.project.name}`, {
          description:
            "Its chats now get your rules and Harbor learns from them.",
        });
      } else if ("error" in reply) {
        toastError("Harbor didn't add this folder", reply.error);
      }
    } catch (error) {
      toastError(
        "Harbor didn't add this folder",
        error instanceof Error ? error.message : undefined,
      );
    } finally {
      setBusy(null);
    }
  };

  const setOn = async (on: boolean): Promise<void> => {
    const set = hereBridge()?.setHarborHere;
    if (!set || !folder || busy) return;
    setBusy("toggle");
    try {
      const reply = await set(folder, on);
      if (!reply.ok) {
        toastError(`Harbor didn't turn ${on ? "on" : "off"}`, reply.error);
        return;
      }
      await recheck();
    } catch (error) {
      toastError(
        `Harbor didn't turn ${on ? "on" : "off"}`,
        error instanceof Error ? error.message : undefined,
      );
    } finally {
      setBusy(null);
    }
  };

  const link = agentLink(checks, vendor);
  const fixAgent = async (): Promise<void> => {
    const live = hereBridge();
    if (!live || busy || link.state === "none") return;
    const update =
      link.state === "off" && link.fix?.startsWith("harbor update");
    setBusy("agent");
    try {
      const reply = update
        ? await live.runUpdate?.()
        : await live.connectAgent?.(vendor);
      if (!reply) {
        toastError(
          "Restart Harbor",
          "This copy of the app cannot connect agents.",
        );
        return;
      }
      if (!reply.ok) {
        toastError(`Harbor didn't connect ${agent}`, reply.error);
        return;
      }
      const after = await recheck();
      if (after?.ok && agentLink(after.checks, vendor).state === "connected") {
        toast.success(`${agent} is connected to Harbor`);
      } else {
        toastError(
          `${agent} still isn't connected`,
          "Run harbor doctor in your terminal to see why.",
        );
      }
    } catch (error) {
      toastError(
        `Harbor didn't connect ${agent}`,
        error instanceof Error ? error.message : undefined,
      );
    } finally {
      setBusy(null);
    }
  };

  const bound = repoBound(checks);

  return {
    supported,
    project,
    connected: bound ?? repo?.connected,
    checks,
    guardOn: setup.data?.ok ? setup.data.guardOn : null,
    link,
    recording: recordingOn(checks),
    busy,
    addProject,
    setOn,
    fixAgent,
  };
}

const ACTION =
  "-my-1 h-6 flex-none px-2 text-xs font-medium text-text-secondary";

/** "Add to Harbor" or "Turn Harbor on": the one button a folder Harbor is not on in gets. */
function AddButton({ here }: { here: HarborHere }): React.ReactElement {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={here.busy !== null}
      aria-busy={here.busy === "project" || undefined}
      onClick={() => void here.addProject()}
      title={
        here.project
          ? "Runs harbor bind in this folder"
          : "Pick this folder, and Harbor runs harbor bind there"
      }
      className={cn(ACTION, KM_FOCUS)}
    >
      {here.busy === "project"
        ? "Adding…"
        : here.project
          ? "Turn Harbor on"
          : "Add to Harbor"}
    </Button>
  );
}

function FixButton({ here }: { here: HarborHere }): React.ReactElement {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={here.busy !== null}
      aria-busy={here.busy === "agent" || undefined}
      onClick={() => void here.fixAgent()}
      className={cn(ACTION, KM_FOCUS)}
    >
      {here.busy === "agent" ? "Fixing…" : "Fix"}
    </Button>
  );
}

/** The Space a project's memory goes to, with the Spaces page's move. */
function SpaceRow({
  folder,
  repo,
  origin,
}: {
  folder: string | null;
  repo: string | null;
  origin: string | undefined;
}): React.ReactElement | null {
  const bindings = useRepoBindings();
  const tree = useKnowledgeTree();
  const move = useMoveRepo();
  const rows = bindings.data ?? [];
  const binding =
    (origin ? rows.find((row) => row.originUrl === origin) : undefined) ??
    bindingFor(rows, folder, repo);
  if (!binding) return null;
  // Don't flash "No Space" while the Spaces list is still loading.
  if (binding.spaceId !== null && tree.data === undefined) return null;
  const spaces = tree.data?.spaces ?? [];
  const current = spaces.find((space) => space.id === binding.spaceId);
  const others = spaces.filter((space) => space.id !== binding.spaceId);
  const name = current?.name ?? "No Space";
  return (
    <Property label="Space">
      {others.length === 0 ? (
        <span className="truncate">{name}</span>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={move.isPending}
              title="The Space this project's memory goes to. Change it to share learnings with other projects."
              className={cn(
                "-mx-1 min-w-0 truncate rounded px-1 text-left hover:bg-sidebar-accent/60 hover:text-text-primary",
                KM_FOCUS,
              )}
            >
              {move.isPending ? "Moving…" : name}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            {others.map((space) => (
              <DropdownMenuItem
                key={space.id}
                onSelect={() =>
                  move.mutate(
                    { bindingId: binding.id, spaceId: space.id },
                    {
                      onSuccess: () =>
                        toast.success(`Memory here goes to ${space.name} now.`),
                    },
                  )
                }
              >
                Move to {space.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </Property>
  );
}

/**
 * The Thread section's rows about Harbor here: Project, Space, Harbor on or
 * paused, the agent's connection and the guard. Without the app, only the
 * project's name, as before.
 */
export function HarborHereRows({
  folder,
  repo,
  vendor,
}: {
  folder: string | null;
  repo: string | null;
  vendor: string;
}): React.ReactElement | null {
  const here = useHarborHere(folder, vendor);
  const agent = agentName(vendor);
  if (!here.supported) {
    return repo ? (
      <Property label="Project">
        <span className="truncate">{repo}</span>
      </Property>
    ) : null;
  }
  const on = here.connected === true;
  const name = here.project?.name ?? repo;
  return (
    <>
      <Property label="Project">
        {name && <span className="min-w-0 truncate">{name}</span>}
        {on ? null : here.connected === false ||
          (here.checks !== null && !here.project && here.connected !== true) ? (
          <>
            {!name && (
              <span className="min-w-0 truncate font-normal text-text-tertiary">
                Not in Harbor
              </span>
            )}
            <span className="ml-auto" />
            <AddButton here={here} />
          </>
        ) : null}
      </Property>
      {on && (
        <SpaceRow folder={folder} repo={repo} origin={here.project?.origin} />
      )}
      {on && here.recording !== null && (
        <Property label="Harbor">
          <span className="min-w-0 flex-1 truncate">
            {here.recording ? "On in this project" : "Paused in this project"}
          </span>
          <Switch
            checked={here.recording}
            disabled={here.busy !== null}
            aria-label="Harbor in this project"
            title="For every agent in this project: harbor on or harbor off"
            onCheckedChange={(next) => void here.setOn(next)}
            className="flex-none"
          />
        </Property>
      )}
      {here.link.state !== "unknown" && (
        <Property label="Connection">
          {here.link.state === "connected" ? (
            <span className="truncate">{agent} is connected</span>
          ) : here.link.state === "none" ? (
            <span
              className="min-w-0 flex-1 truncate text-status-warning"
              title={notInAgent(agent)}
            >
              Not available for {agent} yet
            </span>
          ) : (
            <>
              <span
                className="min-w-0 flex-1 truncate text-status-warning"
                title={`${agent}: ${here.link.detail}`}
              >
                Not connected
              </span>
              <FixButton here={here} />
            </>
          )}
        </Property>
      )}
      {here.guardOn === false && (
        <Property label="Guard">
          <span
            className="truncate font-normal text-text-tertiary"
            title="Harbor's guard is off on this computer, so a rule that blocks a command only counts it."
          >
            Off, rules only count commands
          </span>
        </Property>
      )}
    </>
  );
}

/**
 * The line under the chat's box, only when Harbor's rules do not reach the
 * chat: why, with the one fix. When they do, it says nothing; the folder is
 * on the header's open button and the rules are in the side panel, so a
 * "Runs in ~/x, with Harbor's rules" line under every chat was noise.
 */
export function HarborHereHint({
  folder,
  vendor,
}: {
  folder: string;
  vendor: string;
}): React.ReactElement | null {
  const here = useHarborHere(folder, vendor);
  const agent = agentName(vendor);
  const where = <span className="font-mono">{shortFolder(folder)}</span>;
  if (here.link.state === "none") return <>{notInAgent(agent)}</>;
  if (here.supported && here.link.state === "off") {
    return (
      <span className="inline-flex items-center gap-2">
        <span>Harbor isn&apos;t connected to {agent} here.</span>
        <FixButton here={here} />
      </span>
    );
  }
  if (here.supported && here.connected === false && here.checks !== null) {
    return (
      <span className="inline-flex items-center gap-2">
        <span>Runs in {where}. Harbor isn&apos;t on in this project.</span>
        <AddButton here={here} />
      </span>
    );
  }
  if (here.recording === false) {
    return <>Runs in {where}. Harbor is paused in this project.</>;
  }
  return null;
}

/** On a new chat: a folder Harbor is not on in yet, with the way to add it. */
export function NewChatFolderOffer({
  folder,
  vendor,
}: {
  folder: string | null;
  vendor: string;
}): React.ReactElement | null {
  const here = useHarborHere(folder, vendor);
  // Adding the folder would not help: say what this agent's chats miss instead.
  if (here.link.state === "none") {
    return (
      <p className="mb-4 px-4 text-xs leading-5 text-text-secondary">
        {notInAgent(agentName(vendor))}
      </p>
    );
  }
  if (!folder || !here.supported || here.connected !== false) return null;
  // Wait for the list: a folder is "not added" only once the app has said so.
  if (here.checks === null) return null;
  return (
    <p className="mb-4 flex items-center gap-2 px-4 text-xs leading-5 text-text-secondary">
      <span className="min-w-0 flex-1">
        <span className="font-mono">{shortFolder(folder)}</span> isn&apos;t a
        Harbor project yet, so chats here get no rules and teach Harbor nothing.
      </span>
      <AddButton here={here} />
    </p>
  );
}
