/** First look, step 1: what Harbor is, in one line, and Get started. */
import { motion, useReducedMotion } from "framer-motion";
import { Lock } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { AGENTS } from "@/components/km/model";
import { Button } from "@/components/ui/button";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { thisComputer } from "@/lib/platform-words";

import { FLIGHT } from "./motion";
import { PRESS, Rise } from "./parts";

/** The agents Harbor connects to. */
const WELCOME_AGENTS: readonly AgentId[] = [
  "claude",
  "codex",
  "cursor",
  "copilot",
  "gemini",
  "opencode",
];

/** The shared element: the mark that flies into the title bar on Get started. */
export const MARK_ID = "first-open-harbor-mark";

export function HarborMark({
  className,
}: {
  className: string;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.img
      src="/icon.svg"
      alt=""
      aria-hidden
      draggable={false}
      // Under reduced motion it fades in where it lands; it never flies.
      {...(reduced ? {} : { layoutId: MARK_ID })}
      transition={FLIGHT}
      className={className}
    />
  );
}

export function WelcomeStep({
  onNext,
}: {
  onNext: () => void;
}): React.ReactElement {
  return (
    <div className="w-[560px] max-w-full">
      <Rise>
        <HarborMark className="mb-7 block size-14" />
      </Rise>
      <Rise>
        <h1 className="text-2xl font-semibold leading-tight tracking-[-0.012em] text-text-primary">
          One memory for all your AI agents.
        </h1>
      </Rise>
      <Rise>
        <p className="mt-2.5 max-w-[520px] text-sm leading-normal text-text-tertiary">
          Harbor keeps what your agents learn when you correct them, can share
          it with every agent you connect, and shows you everything they know,
          so you can fix it in one place.
        </p>
      </Rise>
      <Rise className="mt-7 flex items-center gap-3.5 text-xs text-text-tertiary">
        {WELCOME_AGENTS.map((id) => (
          <span key={id} className="inline-flex items-center gap-1.5">
            <AgentLogo id={id} size={14} className="text-text-primary" />
            {AGENTS[id].name}
          </span>
        ))}
      </Rise>
      <Rise className="mt-7 flex items-center gap-2">
        <Button data-primary onClick={onNext} className={`h-8 px-3 ${PRESS}`}>
          Get started
        </Button>
      </Rise>
      <Rise>
        <p className="mt-3.5 flex items-center gap-1.5 text-xs text-text-tertiary">
          <Lock aria-hidden className="size-[13px]" />
          Takes about a minute. Nothing leaves {thisComputer()}.
        </p>
      </Rise>
    </div>
  );
}
