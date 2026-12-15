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
import { agentSetupWords } from "@/components/km/doctor-health";
import { useDoctorReport } from "@/components/km/doctor-query";
import { HiddenProjectsSettings } from "@/components/km/hidden-projects";
import {
  dayLabel,
  isChatOnlyAgent,
  type LogoId,
  timeLabel,
} from "@/components/km/model";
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
import type {
  EditorChoice,
  KnowledgeSessions,
} from "@/lib/api/knowledge-contract";
import { useMcpConnectionStatus } from "@/lib/api/mcp-setup";
import { pageRhythm } from "@/lib/page-layout";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";
import {
  SettingsCode,
  SettingsRow,
  type SettingsRowField,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

interface LocalAgent {
  /** The backend's provider key (`MINT_PROVIDER` in the CLI). */
  readonly provider: string;
  /** The same agent in the knowledge scan, or a chat agent Harbor wires (Antigravity). */
  readonly agent: LogoId;
  readonly title: string;
}

const LOCAL_AGENTS: readonly LocalAgent[] = [
  { provider: "claude_code", agent: "claude", title: "Claude Code" },
  { provider: "codex", agent: "codex", title: "Codex" },
  { provider: "cursor", agent: "cursor", title: "Cursor" },
  { provider: "copilot", agent: "copilot", title: "Copilot" },
  { provider: "gemini_cli", agent: "gemini", title: "Gemini CLI" },
  { provider: "opencode", agent: "opencode", title: "OpenCode" },
  { provider: "antigravity", agent: "antigravity", title: "Antigravity" },
];

/** An agent's newest session in any repo, or null when the scan has none. */
export function lastSessionOf(
  sessions: KnowledgeSessions | undefined,
  agent: LogoId,
): string | null {
  // The scan reads the sessions of agents whose rules it reads.
  if (isChatOnlyAgent(agent)) return null;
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
    does: "Checks every part and gives the fix for anything broken.",
  },
  {
    run: "harbor bind",
    does: "Turns Harbor on in another project. Run it in that folder.",
  },
  { run: "harbor local", does: "Sets up an agent you installed after Harbor." },
  {
    run: "harbor uninstall",
    does: "Takes Harbor out of every agent on this machine.",
  },
];

function AgentRow({
  agent,
  connected,
  words,
  lastActiveAt,
}: {
  agent: LocalAgent;
  connected: boolean;
  /** doctor's word on this agent ("Needs harbor init"), the card's own source. */
  words: string;
  lastActiveAt: string | null;
}): React.ReactElement {
  return (
    <SettingsRow
      as="li"
      label={agent.title}
      control={
        <span className="flex items-center gap-4 text-xs text-text-tertiary">
          {connected && lastActiveAt ? (
            <span>
              Last session{" "}
              {/* "Today at 12:47 PM", the way History says a time. */}
              {dayLabel(lastActiveAt, new Date())} at {timeLabel(lastActiveAt)}
            </span>
          ) : null}
          {/* The words alone, in grey: six green chips or dots in a column
              read louder than what they say. "Not set up with Harbor", never
              "not on this machine": the checks above may have found it
              installed. */}
          <span className="whitespace-nowrap text-text-secondary">{words}</span>
        </span>
      }
    />
  );
}

/**
 * What the list says about an agent. doctor's report when the desktop app has
 * one, the same one "Is Harbor working" reads: the server's list of agents
 * that hold a token said "Set up" while doctor found their hooks needing
 * `harbor init` (12-13). The token list is the answer only where doctor
 * cannot run (a plain browser).
 */
export function agentWords(
  doctorWords: string | null,
  connected: boolean,
): string {
  if (doctorWords !== null) return doctorWords;
  return connected ? "Set up" : "Not set up with Harbor";
}

export function LocalAgentsSettings(): React.ReactElement {
  const { data: status } = useMcpConnectionStatus();
  const { data: summary } = useSummary();
  const {
    lockedWhy,
    query: { data: report, error },
  } = useDoctorReport();
  // In the app, wait for doctor rather than show the token list's answer
  // first and flip it a moment later.
  const waiting = lockedWhy === null && !report && !error;

  return (
    <div className={cn("flex flex-col", pageRhythm.sections)}>
      <SettingsSection title="Your agents">
        {/* Rows straight in the card, 16px in, as SettingsRow sits: a
            SettingsBlock around them padded the list twice. */}
        <ul
          aria-label="Your agents"
          className="flex flex-col divide-y divide-border"
        >
          {LOCAL_AGENTS.map((agent) => {
            const connected =
              status?.providers?.includes(agent.provider) ?? false;
            const words = waiting
              ? "Checking"
              : agentWords(
                  report ? agentSetupWords(report, agent.agent) : null,
                  connected,
                );
            return (
              <AgentRow
                key={agent.provider}
                agent={agent}
                connected={words === "Set up"}
                words={words}
                lastActiveAt={lastSessionOf(summary?.sessions, agent.agent)}
              />
            );
          })}
        </ul>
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
        {/* One row per command, as every settings card lists its things. */}
        {COMMANDS.map((command) => (
          <SettingsRow
            key={command.run}
            label={<SettingsCode>{command.run}</SettingsCode>}
            description={command.does}
          />
        ))}
      </SettingsSection>
    </div>
  );
}

/**
 * The one editor choice the desktop app keeps (`useEditors`), as a select.
 * "Open files in" here and "Open in editor" under Settings, Chats both draw
 * it, so the two always show the same editor.
 */
export function EditorSelect({
  field,
  choice,
  choose,
}: {
  field: SettingsRowField;
  choice: EditorChoice;
  choose: (name: string) => void;
}): React.ReactElement {
  return (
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
          <EditorSelect field={field} choice={choice} choose={choose} />
        )}
      />
    </SettingsSection>
  );
}
