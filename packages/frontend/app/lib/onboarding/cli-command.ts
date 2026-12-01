/**
 * The one command that sets Harbor up, as every screen prints it. It mirrors
 * `packages/cli/README.md`. It signs in with the install secret, no browser.
 * An edition can print its own (`cliInitCommand` in the plug).
 */
import { NEWCOMER } from "@/lib/edition-copy";

/** The npm package the free CLI is published as. */
export const CLI_PACKAGE = "harborloop";

export const CLI_INIT_COMMAND = `npx ${CLI_PACKAGE} init --local`;

/**
 * The agent setup prompt around its first step, which names the command and
 * how it signs in, and the package the edition's CLI is published as. The rest
 * is the same for every edition.
 */
export function agentSetupPrompt(
  firstStep: string,
  cliPackage: string = CLI_PACKAGE,
): string {
  return [
    "Set up Harbor in this repo for me.",
    "",
    firstStep,
    `2. If it lists my Spaces and says to pick one, ask me which, then run \`npx ${cliPackage} bind --project "<Space>"\`. If Harbor refuses it as a person's decision, show me the exact command to run in my own terminal, and wait until I have run it.`,
    "3. Show me what it printed. Then tell me to open a new session in this repo, because Harbor starts with the next session.",
  ].join("\n");
}

/**
 * What "Set up with your agent" on Get started copies: the install step as
 * instructions for Claude Code, Codex, Cursor or Copilot to carry out in
 * the repo.
 *
 * Each line answers something an agent's shell does differently from a
 * person's terminal (`packages/cli/src/commands/init.ts`):
 *
 * - `init --local` sends the install secret, so Harbor's hooks keep it the
 *   person's to run, and the agent asks them to.
 * - With no terminal, init turns Harbor on without asking and does not pick a
 *   Space when there are several. It names them and says to bind, so the agent
 *   asks the person and binds.
 * - Where Harbor's hooks already run (a second repo on the same machine), they
 *   refuse the agent's own `bind` as a person's decision,
 *   so the agent shows the person the command and waits for them to run it.
 * - The hooks load when a session starts, so the agent that ran it is not yet
 *   connected. It says so rather than claiming Harbor is on in this session.
 */
export const AGENT_SETUP_PROMPT = agentSetupPrompt(
  `1. Ask me to run \`${CLI_INIT_COMMAND}\` from the repo root in my own terminal. It signs in to the Harbor app on this machine. Wait until I say I have run it.`,
);

/**
 * What "Copy a first task" on Get started copies: one prompt that ticks steps
 * three and four together. The first prompt in a repo Harbor is on is the
 * session (Harbor answers it), and the conventions it records are the
 * learning.
 *
 * Worded to land live, because step four counts only a learning that went
 * live (`getting-started.service.ts`). "Coding conventions" and "skip setup and
 * install steps" keep it clear of the install hold (`capture-policy.ts`
 * HOLD_REASONS), which would send it to Review and leave the step open. Three,
 * not "everything": the first rules a person reads should be worth reading.
 */
export const FIRST_TASK_PROMPT = [
  "Look around this repo and tell me in a few lines what it does and how it is built.",
  `Then record in Harbor the 3 conventions ${NEWCOMER} would most need to follow when writing code here, one learning each. Skip setup and install steps.`,
].join(" ");
