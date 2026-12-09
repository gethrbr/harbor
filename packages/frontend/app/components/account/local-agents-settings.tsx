/**
 * Coding agents, on the local edition: which agents `harbor local` set up,
 * and when each last ran a session here.
 *
 * The time is the agent's own newest session from this Mac's scan
 * (`sessions.lastAt` in the knowledge summary), never the connection's
 * `lastActiveAt`: `harbor local` connects every agent at once, so that stamp
 * was the same minute for all four and read as made up. With no session on
 * record the row says only "Set up". Agents are "set up", projects are
 * "Harbor on" or "Harbor off": one word per idea.
 *
 * No token cards. `harbor local` already wrote every agent's token and config,
 * and the app answers only on this machine, so a "generate a token and paste
 * the config" step has nothing left to do, and a Revoke button only breaks a
 * working setup. The commands below are the whole surface.
 */
import { Link } from "react-router";

import { useSummary } from "@/components/km/api";
import { HiddenProjectsSettings } from "@/components/km/hidden-projects";
import { dayLabel, timeLabel } from "@/components/km/model";
import { useEditors } from "@/components/km/open-file";
import { KM_PATHS } from "@/components/km/paths";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { AgentId, KnowledgeSessions } from "@/lib/api/knowledge-contract";
import { useMcpConnectionStatus } from "@/lib/api/mcp-setup";
import { pageRhythm } from "@/lib/page-layout";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";
import {
  SettingsBlock,
  SettingsRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

interface LocalAgent {
  /** The backend's provider key (`MINT_PROVIDER` in the CLI). */
  readonly provider: string;
  /** The same agent in the knowledge scan. */
  readonly agent: AgentId;
  readonly title: string;
}

const LOCAL_AGENTS: readonly LocalAgent[] = [
  { provider: "claude_code", agent: "claude", title: "Claude Code" },
  { provider: "codex", agent: "codex", title: "Codex" },
  { provider: "cursor", agent: "cursor", title: "Cursor" },
  { provider: "copilot", agent: "copilot", title: "Copilot" },
  { provider: "gemini_cli", agent: "gemini", title: "Gemini CLI" },
  { provider: "opencode", agent: "opencode", title: "OpenCode" },
];

/** An agent's newest session in any repo, or null when the scan has none. */
export function lastSessionOf(
  sessions: KnowledgeSessions | undefined,
  agent: AgentId,
): string | null {
  let newest: string | null = null;
  for (const byAgent of Object.values(sessions?.lastAt ?? {})) {
    const at = byAgent[agent];
    if (at && (newest === null || Date.parse(at) > Date.parse(newest))) {
      newest = at;
    }
  }
  return newest;
}

const COMMANDS: readonly { readonly run: string; readonly does: string }[] = [
  {
    run: "harbor doctor",
    does: "checks every part and gives the fix for anything broken",
  },
  {
    run: "harbor bind",
    does: "turns Harbor on in another project; run it in that folder",
  },
  { run: "harbor local", does: "sets up an agent you installed after Harbor" },
  {
    run: "harbor uninstall",
    does: "takes Harbor out of every agent on this machine",
  },
];

function AgentRow({
  agent,
  connected,
  lastActiveAt,
}: {
  agent: LocalAgent;
  connected: boolean;
  lastActiveAt: string | null;
}): React.ReactElement {
  return (
    <li className="flex items-center justify-between gap-4 py-2 text-sm">
      <span className="text-text-primary">{agent.title}</span>
      <span className="flex items-center gap-2 text-xs text-text-tertiary">
        {connected && lastActiveAt ? (
          <span>
            Last session{" "}
            {/* "Today at 12:47 PM", the way History says a time. */}
            {dayLabel(lastActiveAt, new Date())} at {timeLabel(lastActiveAt)}
          </span>
        ) : null}
        {/* A badge with one word, as every status in the app (decided
            2026-12-09). "Not set up with Harbor", never "not on this
            machine": the checks above may have found it installed. */}
        <span
          className={cn(
            "inline-flex h-5 items-center whitespace-nowrap rounded-md px-1.5 font-medium",
            connected
              ? "bg-status-success/15 text-status-success"
              : "bg-status-warning/15 text-status-warning",
          )}
        >
          {connected ? "Set up" : "Not set up with Harbor"}
        </span>
      </span>
    </li>
  );
}

export function LocalAgentsSettings(): React.ReactElement {
  const { data: status } = useMcpConnectionStatus();
  const { data: summary } = useSummary();

  return (
    <div className={cn("flex flex-col", pageRhythm.sections)}>
      <SettingsSection title="Your agents">
        <SettingsBlock>
          <ul className="flex flex-col divide-y divide-border">
            {LOCAL_AGENTS.map((agent) => (
              <AgentRow
                key={agent.provider}
                agent={agent}
                connected={status?.providers?.includes(agent.provider) ?? false}
                lastActiveAt={lastSessionOf(summary?.sessions, agent.agent)}
              />
            ))}
          </ul>
        </SettingsBlock>
      </SettingsSection>

      <OpenFilesIn />

      <SettingsSection title="Setup">
        {/* A row straight in the card: SettingsRow pads itself, and a
            SettingsBlock around it doubled the inset (polish-sweep, 12-07). */}
        <SettingsRow
          label="Run setup again"
          description={`Check the setup, read ${thisComputer()}, choose your projects and see the report, as on the first day.`}
          control={
            <Button asChild variant="outline" size="sm">
              <Link to={`${KM_PATHS.firstOpen}?again=1`}>Run setup again</Link>
            </Button>
          }
        />
      </SettingsSection>

      <HiddenProjectsSettings />

      <SettingsSection title="From the command line">
        <SettingsBlock>
          <ul className="flex flex-col gap-1.5 text-xs text-text-tertiary">
            {COMMANDS.map((command) => (
              <li key={command.run}>
                <code className="font-mono text-xs text-text-secondary">
                  {command.run}
                </code>{" "}
                {command.does}
              </li>
            ))}
          </ul>
        </SettingsBlock>
      </SettingsSection>
    </div>
  );
}

/**
 * "Open files in": which code editor "Open in ..." uses. Only in the desktop
 * app, which finds the editors on this Mac (never Xcode; TextEdit last).
 */
function OpenFilesIn(): React.ReactElement | null {
  const { choice, choose } = useEditors();
  if (!choice) return null;
  return (
    <SettingsSection title="Files">
      <SettingsRow
        label="Open files in"
        description="The editor a rule, memory or skill file opens in."
        control={(field) => (
          <Select value={choice.chosen} onValueChange={choose}>
            <SelectTrigger {...field} className="w-[220px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choice.found.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
    </SettingsSection>
  );
}
