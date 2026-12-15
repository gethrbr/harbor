/**
 * An agent's real logo, the one mark that stands for Claude Code, Codex,
 * Cursor, Copilot, Gemini CLI, OpenCode or Antigravity across the app. The
 * brand colour stays inside the logo; the ink logos use the text tokens, so
 * they read on the light theme and on Night's #121312 alike.
 */
import { AntigravityIcon } from "@/assets/agents/AntigravityIcon";
import { ClaudeIcon } from "@/assets/agents/ClaudeIcon";
import { CodexIcon } from "@/assets/agents/CodexIcon";
import { CopilotIcon } from "@/assets/agents/CopilotIcon";
import { CursorIcon } from "@/assets/agents/CursorIcon";
import { GeminiIcon } from "@/assets/agents/GeminiIcon";
import { OpenCodeIcon } from "@/assets/agents/OpenCodeIcon";
import { cn } from "@/lib/utils";

import { type LogoId, logoName } from "./model";

/** 14 in dense row meta, 16 beside a name, 20 where the logo is the node itself. */
export type AgentLogoSize = 14 | 16 | 20;

const ICONS: Record<
  LogoId,
  (props: { className?: string; size?: number }) => React.ReactElement
> = {
  claude: ClaudeIcon,
  codex: CodexIcon,
  cursor: CursorIcon,
  copilot: CopilotIcon,
  gemini: GeminiIcon,
  opencode: OpenCodeIcon,
  antigravity: AntigravityIcon,
};

const SIZE_CLASS: Record<AgentLogoSize, string> = {
  14: "size-3.5",
  16: "size-4",
  20: "size-5",
};

export interface AgentLogoProps {
  id: LogoId;
  size?: AgentLogoSize;
  /**
   * True when no visible name sits beside the logo: it then carries the
   * agent's name itself, for screen readers and as a tooltip. Leave it off
   * when the name is written next to it, so the name is not read twice.
   */
  alone?: boolean;
  className?: string;
}

export function AgentLogo({
  id,
  size = 16,
  alone = false,
  className,
}: AgentLogoProps): React.ReactElement {
  const Icon = ICONS[id];
  const logo = (
    <Icon
      size={size}
      className={cn("flex-none", SIZE_CLASS[size], !alone && className)}
    />
  );
  if (!alone) return logo;
  const name = logoName(id);
  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      className={cn("inline-flex flex-none", className)}
    >
      {logo}
    </span>
  );
}
