/**
 * Confidence moves when an agent uses a rule, not when Harbor serves it.
 *
 * Without this switch, a served atom earns twice whether or not anyone read it:
 * +0.01 on the serve (`recordSuccessfulInjection`) and +0.02 at the session's
 * close (`reinforceFromSessionUsage` over everything the session was served).
 * Facts that are re-sent often but never used keep ranking up. With the switch
 * on, a serve stamps only the serve clock, and the close reinforces only the
 * atoms the agent cited.
 *
 * It is off unless named, because it moves ranking. `KG_REINFORCE_ON_USE` is
 * unset (the default behaviour), `all`, or a comma list of workspace ids.
 *
 * Sessions not asked to cite (`citationPromptShown` false) reinforce nothing
 * under it, since nothing they used can be told from what they ignored.
 */
export function reinforcesOnUse(workspaceId: string): boolean {
  const raw = (process.env.KG_REINFORCE_ON_USE ?? '').trim();
  if (raw === '') return false;
  if (raw === 'all') return true;
  return raw
    .split(',')
    .map((id) => id.trim())
    .includes(workspaceId);
}
