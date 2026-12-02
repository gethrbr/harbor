/**
 * Coding agents, on the local edition: which agents `harbor local` connected,
 * and when each last reached Harbor.
 *
 * No token cards. `harbor local` already wrote every agent's token and config,
 * and the app answers only on this machine, so a "generate a token and paste
 * the config" step has nothing left to do, and a Revoke button only breaks a
 * working setup. The commands below are the whole surface.
 */
import { CheckCircle2 } from "lucide-react";

import { useMcpConnectionStatus } from "@/lib/api/mcp-setup";
import { pageRhythm } from "@/lib/page-layout";
import { cn } from "@/lib/utils";
import {
  SettingsBlock,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

interface LocalAgent {
  /** The backend's provider key (`MINT_PROVIDER` in the CLI). */
  readonly provider: string;
  readonly title: string;
}

const LOCAL_AGENTS: readonly LocalAgent[] = [
  { provider: "claude_code", title: "Claude Code" },
  { provider: "codex", title: "Codex" },
  { provider: "cursor", title: "Cursor" },
  { provider: "copilot", title: "GitHub Copilot" },
];

const COMMANDS: readonly { readonly run: string; readonly does: string }[] = [
  {
    run: "harbor doctor",
    does: "checks every part and gives the fix for anything broken",
  },
  {
    run: "harbor bind",
    does: "turns Harbor on in another repo; run it inside that repo",
  },
  { run: "harbor local", does: "connects an agent you installed after Harbor" },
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
          <>
            <CheckCircle2 className="size-3 text-[hsl(var(--certainty-green-text))]" />
            Connected. Last active {new Date(lastActiveAt).toLocaleString()}
          </>
        ) : connected ? (
          "Connected, not used yet."
        ) : (
          "Not connected on this machine."
        )}
      </span>
    </li>
  );
}

export function LocalAgentsSettings(): React.ReactElement {
  const { data: status } = useMcpConnectionStatus();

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
                lastActiveAt={
                  status?.lastActiveAtByProvider?.[agent.provider] ?? null
                }
              />
            ))}
          </ul>
        </SettingsBlock>
      </SettingsSection>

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
