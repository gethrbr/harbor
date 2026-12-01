/**
 * Your coding agents, and the personal token that connects them. A section
 * of the Account dialog.
 *
 * The token is personal: it is minted for one user, revoking it disconnects
 * one laptop, and no other account can see or use it. Workspace state
 * (bound repos, what reaches each one) lives on `/agents` instead, so the two
 * scopes never share a page.
 */
import { useState } from "react";

import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  useGenerateMcpToken,
  useMcpConnectionStatus,
  useRevokeMcpToken,
} from "@/lib/api/mcp-setup";
import {
  AGENT_HINT_HEADING,
  AGENT_HINT_HOME,
  AGENT_HINT_OWNER,
  AGENT_HINT_READER,
} from "@/lib/edition-copy";
import { CLI_INIT_COMMAND, CLI_PACKAGE } from "@/lib/onboarding/cli-command";
import { pageRhythm } from "@/lib/page-layout";
import { cn } from "@/lib/utils";
import { CopyBlock } from "@/routes/app/settings/_components/copy-block";
import {
  SettingsBlock,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

const MCP_URL =
  (import.meta.env?.VITE_MCP_URL as string | undefined) ??
  "http://localhost:8001/mcp";

/**
 * `~/.claude.json`, and every other spelling of this is a file Claude Code
 * does not read `mcpServers` from. This page said `~/.claude/mcp.json` - which
 * does not exist at all - and the CLI wrote `~/.claude/settings.json`, which
 * exists, merges, and connects nothing. Both were the same mistake: the entry
 * has ONE home and it is beside `~/.claude/`, not inside it. `harborloop`'s
 * `resolveClaudePaths().mcpConfigPath` is the same value; keep them equal.
 */
const CLAUDE_CONFIG_PATH = "~/.claude.json";
const CLAUDE_MD_PATH = "~/.claude/CLAUDE.md";
const CURSOR_CONFIG_PATH = "~/.cursor/mcp.json";

function buildMcpConfig(token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        // `harbor`, not a display name, and `http`, not `url`. This is the
        // exact entry `harborloop`'s `buildMcpServerEntry` writes: the key is
        // the wire contract the hooks read their bearer out of
        // (`mcpServers.<key>.headers.Authorization`), and `http` is the only
        // transport string Claude Code accepts for a remote server.
        harbor: {
          type: "http",
          url: MCP_URL,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}

/**
 * Cursor's entry, in Cursor's own shape. The missing `type` is deliberate:
 * Cursor infers the transport from the entry's shape, and an extra key risks
 * the whole file being rejected. `harborloop`'s `buildMcpServerEntry` writes
 * the same key set (`headers,url`).
 *
 * Cursor parses this file as JSONC. If it has comments, merge by hand: the CLI
 * declines to rewrite a commented file rather than delete the comments.
 */
function buildCursorMcpConfig(token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        harbor: {
          url: MCP_URL,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}

/**
 * The alternative for people who want `harbor` on their PATH. Two lines,
 * because `npm i -g` alone leaves you at a command you have to know.
 */
const cliPackage = (): string => CLI_PACKAGE;

const cliInstall = (): string => `npm install -g ${cliPackage()}
harbor init`;

const CLI_VERIFY = `harbor status`;

/** The setup command. */
const initCommand = (): string => CLI_INIT_COMMAND;

/**
 * The same contract the MCP server's own instructions give
 * (`mcp-server/src/server.ts`, `buildServerInstructions`). It tells agents to
 * omit `scope`: the server resolves the Space from the repo, and a guessed
 * `{level:"workspace"}` files the fact in the wrong place.
 */
const CLAUDE_MD_HINT = `${AGENT_HINT_HEADING}
Before you answer the user's first message, call the MCP tool \`harbor_get_knowledge\` with \`{"taskContext": "<what the user just asked for>"}\`. It returns ${AGENT_HINT_OWNER} conventions, past work and patterns. Apply them to the code you write or review.

It is a search, so keep asking. Call it again whenever the work moves to a new area, or you meet a name, file, decision or config value you do not know. Never guess: one query costs far less than a wrong assumption.

Record learnings as you work, at the moment of insight rather than at the end: call \`harbor_record_learning\`, one finding per record, written so ${AGENT_HINT_READER} reading only that sentence next month understands it.
- Set \`kind\`: "we always X / never Y", or a decision, is \`CONVENTION\` (keep the reason). The same structure 3+ times is \`PATTERN\`. A surprise that cost time is \`GOTCHA\`. How the user likes to work is \`PREFERENCE\`. A lasting fact about the company is \`FACT\`.
- Do not record what Harbor already gave you. If the tool says it is already ${AGENT_HINT_HOME}, stop.
- Omit \`scope\`: the server works out the Space from this repo. Name one only for a fact that is deliberately not about this repo.
- Corrected? Call \`harbor_revoke_learning\` with the id \`harbor_record_learning\` returned, or with a \`contentMatch\` substring if the id has scrolled away.`;

interface AgentSetup {
  /** The backend's provider enum value. Its own connection row hangs off this. */
  readonly provider: string;
  readonly title: string;
  readonly blurb: string;
  readonly configPath: string;
  readonly buildConfig: (token: string) => string;
  /** The second snippet, where the agent has a prompt file worth appending to. */
  readonly hint?: { readonly path: string; readonly content: string };
}

/**
 * One row per agent. The mint takes a provider, the status endpoint returns
 * `providers[]`, and revoke takes `?provider=`, so each card handles its own
 * agent's token.
 *
 * An MCP entry is the pull half only: the agent can ask the brain, but recall
 * on every session and capture on the way out are hooks, written by
 * `npx harborloop init`. Each card says so, so a person who pastes the config
 * and sees no injection is not told they are set up.
 */
const AGENTS: readonly AgentSetup[] = [
  {
    provider: "claude_code",
    title: "Claude Code",
    blurb:
      "Generate a personal token, drop the config in, and Claude Code reads from Harbor.",
    configPath: CLAUDE_CONFIG_PATH,
    buildConfig: buildMcpConfig,
    hint: { path: CLAUDE_MD_PATH, content: CLAUDE_MD_HINT },
  },
  {
    provider: "cursor",
    title: "Cursor",
    blurb:
      "The same token flow, in Cursor's own file. Its token is separate from Claude Code's, so revoking one leaves the other alone.",
    configPath: CURSOR_CONFIG_PATH,
    buildConfig: buildCursorMcpConfig,
    // No prompt-file hint: Cursor does not read CLAUDE.md.
  },
];

/**
 * The CLI block sits above the token cards on purpose: the cards are the
 * fallback. A pasted MCP entry is only the pull half, and `init` is the only
 * thing that writes the recall and capture hooks.
 *
 * It leads with the command Get started prints (`CLI_INIT_COMMAND`), so the
 * first pages a new person reads give the same first step. The binary is
 * `harbor` but the package is `harborloop`, so both commands are spelled out.
 */
function CliSetupCard() {
  return (
    <SettingsSection title="Set up from the command line">
      <SettingsBlock>
        <p className="text-xs text-text-tertiary">
          One command wires every agent on this machine: it signs you in, writes
          each one&apos;s MCP entry, and installs the hooks that make context
          arrive on its own. Run it in the repo you work in. The cards below
          connect the tools only.
        </p>

        <CopyBlock content={initCommand()} label="Set up Harbor" />

        <p className="text-xs text-text-tertiary">
          Want the <code className="font-mono text-xs">harbor</code> command on
          your PATH? Install it globally instead:
        </p>

        <CopyBlock content={cliInstall()} label="Install globally" />

        <ul className="flex flex-col gap-1.5 text-xs text-text-tertiary">
          <li>
            <code className="font-mono text-xs">harbor</code> is the command;{" "}
            <code className="font-mono text-xs">{cliPackage()}</code> is the
            package name on npm. Nothing installs a{" "}
            <code className="font-mono text-xs">{cliPackage()}</code> binary.
          </li>
          <li>
            It configures Claude Code, Codex, Cursor and GitHub Copilot,
            whichever it finds. Re-running it is safe: it replaces its own
            entries and leaves everyone else&apos;s alone.
          </li>
        </ul>

        <CopyBlock content={CLI_VERIFY} label="Check it worked" />

        <p className="text-xs text-text-tertiary">
          <code className="font-mono text-xs">harbor doctor</code> names the
          file it wrote for each agent and tells you what is missing.{" "}
          <code className="font-mono text-xs">harbor off</code> pauses Harbor on
          this machine without uninstalling anything.
        </p>
      </SettingsBlock>
    </SettingsSection>
  );
}

function AgentSetupCard({ agent }: { agent: AgentSetup }) {
  const { t } = useTranslation("context");
  const { data: status } = useMcpConnectionStatus();
  const generateMutation = useGenerateMcpToken();
  const revokeMutation = useRevokeMcpToken();
  const [generatedToken, setGeneratedToken] = useState<string | null>(null);
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);

  // This agent's own row, never the workspace-wide flag. `status.connected`
  // is true as soon as ANY client is connected, so reading it here would light
  // up every card the moment one was set up - and the person would be looking at
  // a green "Connected." over an agent that has never had a token.
  const isConnected = status?.providers?.includes(agent.provider) ?? false;
  const lastUsedAt = status?.lastActiveAtByProvider?.[agent.provider] ?? null;

  const handleGenerate = async () => {
    try {
      const result = await generateMutation.mutateAsync(agent.provider);
      setGeneratedToken(result.token);
    } catch {
      // handled by mutation
    }
  };

  const handleRevoke = () => {
    // Scoped to THIS agent - see `revokeToken`'s note on why the provider is
    // required rather than optional.
    revokeMutation.mutate(agent.provider, {
      onSuccess: () => {
        setGeneratedToken(null);
        setConfirmingRevoke(false);
      },
    });
  };

  const mcpJsonConfig = generatedToken ? agent.buildConfig(generatedToken) : "";

  return (
    <SettingsSection title={agent.title}>
      <SettingsBlock>
        {/* Stacked below `sm`: side by side at 375px the buttons leave the
            blurb about 100px. */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <p className="min-w-0 text-xs text-text-tertiary">
            {agent.blurb}{" "}
            <span className="whitespace-nowrap">
              Config goes in{" "}
              <code className="font-mono text-xs">{agent.configPath}</code>.
            </span>
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={handleGenerate}
              loading={generateMutation.isPending}
            >
              {isConnected
                ? t("setup.regenerateToken")
                : t("setup.generateToken")}
            </Button>
            {isConnected && (
              <Button
                variant="destructive-ghost"
                size="sm"
                onClick={() => setConfirmingRevoke(true)}
                disabled={revokeMutation.isPending}
              >
                {t("setup.revokeToken")}
              </Button>
            )}
          </div>
        </div>

        {/* "Connected." only once the token has been used, and the use is
            this agent's own (`lastActiveAtByProvider`), since the
            workspace-wide `lastActiveAt` is the newest token's. */}
        {isConnected && !generatedToken && (
          <div className="flex items-center gap-2 text-xs text-text-tertiary">
            {lastUsedAt ? (
              <>
                <CheckCircle2 className="size-3 text-[hsl(var(--certainty-green-text))]" />
                <span>Connected.</span>
                <span>
                  {t("setup.lastActive", {
                    time: new Date(lastUsedAt).toLocaleString(),
                  })}
                </span>
              </>
            ) : (
              <span>Set up, not used yet.</span>
            )}
          </div>
        )}

        {generatedToken && (
          <div className="flex flex-col gap-3">
            <div className="flex items-start gap-2 rounded-lg border border-chart-4/30 bg-chart-4/5 p-3">
              <AlertTriangle className="mt-0.5 size-3 shrink-0 text-chart-4" />
              <p className="text-xs text-text-secondary">
                {t("setup.tokenWarning")}
              </p>
            </div>
            <CopyBlock
              content={mcpJsonConfig}
              label={`Add to ${agent.configPath}`}
            />
            {agent.hint && (
              <CopyBlock
                content={agent.hint.content}
                label={`Append to ${agent.hint.path}`}
              />
            )}
            {/* The half this page cannot give you, said where it is read.
                An MCP entry is PULL - the agent can ask. Recall on every session
                and capture on the way out are hooks, and only `init` writes
                those. Somebody who pastes the block above and sees nothing
                injected has been told they are finished. */}
            <p className="text-xs text-text-tertiary">
              This connects the tools only. To have your knowledge arrive on its
              own, and learnings saved on the way out, run{" "}
              <code className="font-mono text-xs">{initCommand()}</code> on this
              machine. It sets up every agent it finds.
            </p>
          </div>
        )}
      </SettingsBlock>

      {/* Mounted outside the `isConnected` branch because a successful revoke
          flips that branch off while this is still open. */}
      <AlertDialog
        open={confirmingRevoke}
        onOpenChange={(next) => {
          if (!revokeMutation.isPending) setConfirmingRevoke(next);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke the {agent.title} token?</AlertDialogTitle>
            <AlertDialogDescription>
              {t("setup.revokeConfirm")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeMutation.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={revokeMutation.isPending}
              onClick={(event) => {
                // Closes on success; on failure the hook's toast speaks and
                // the dialog stays for another try.
                event.preventDefault();
                handleRevoke();
              }}
            >
              {revokeMutation.isPending ? "Revoking…" : t("setup.revokeToken")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

export function CodingAgentsSettings(): React.ReactElement {
  return (
    <div className={cn("flex flex-col", pageRhythm.sections)}>
      <CliSetupCard />

      {AGENTS.map((agent) => (
        <AgentSetupCard key={agent.provider} agent={agent} />
      ))}
    </div>
  );
}
