/**
 * What each Getting started step is called, wherever it is listed.
 *
 * One list shared by `/start` and the sidebar card, so the two cannot drift.
 * The one-line summaries stay on `/start`: only that page says more than the
 * name.
 */
import type { GettingStartedStepId } from "@/lib/api/getting-started";

const STEP_TITLES: Record<GettingStartedStepId, string> = {
  set_up_spaces: "Set up your Spaces",
  install_cli: "Connect your AI",
  first_session: "Run one agent session",
  first_learning: "See your first learning",
  bind_repo: "Turn Harbor on in your other repos",
  write_rule: "Write your first rule",
  approve_learning: "Approve your first learning",
};

/**
 * The same steps in a few words, for the folded card's one line ("1 of 4 done
 * · Next: Install Harbor"), which has a 200px rail to fit in.
 */
const STEP_SHORT_TITLES: Record<GettingStartedStepId, string> = {
  set_up_spaces: "Set up Spaces",
  install_cli: "Connect your AI",
  first_session: "Run a session",
  first_learning: "See a learning",
  bind_repo: "Bind more repos",
  write_rule: "Write a rule",
  approve_learning: "Approve a learning",
};

export function gettingStartedStepTitle(
  id: GettingStartedStepId,
  short = false,
): string {
  return (short ? STEP_SHORT_TITLES : STEP_TITLES)[id];
}

/** `/start` with one step opened, the address every listed step links to. */
export function startStepHref(id: GettingStartedStepId): string {
  return `/start?step=${id}`;
}
