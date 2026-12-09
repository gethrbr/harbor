/** Words the app shows, kept in one place so each reads the same everywhere. */

export const AGENT_HINT_HEADING = "## Harbor context";
export const AGENT_HINT_OWNER = "this project's";
export const AGENT_HINT_READER = "someone";
export const AGENT_HINT_HOME = "in Harbor";

export const NEWCOMER = "a newcomer";

/**
 * When a guardrail change reaches the agents. Each agent's hook re-reads the
 * guardrails from the local app in the background at most every 30 seconds
 * as it runs commands (`GUARDRAIL_REFRESH_INTERVAL_MS` in the CLI's
 * `hooks/_guardrail-refresh.mjs`), so "each machine's next sync" was a cloud
 * word for what is, on one Mac, about half a minute.
 */
export const GUARDRAIL_PICKUP = "within about 30 seconds";

export const CORRECTOR = "someone";
export const CORRECTOR_POSSESSIVE = "their";
export const POLICY_READERS_NOTE = "";
export const CONVENTION_KIND_HINT = "Rules about how the work is done.";
export const BRAIN_DESCRIPTION =
  "Whether a rule an agent learns is saved right away or waits for you, when unused rules are archived, and how much an agent gets each time it looks something up.";

export const OUTSIDE_REPOS_OFF =
  "Off: Harbor sends nothing from these folders. Agents there get no rules and save nothing.";
export const SPACES_EMPTY_NEXT =
  "Create a Space when some rules should not reach every agent.";

export const ALWAYS_ON_ADD_REFUSED =
  "This workspace does not allow adding always-on rules";
export const ALWAYS_ON_SCOPE_RIGHTS = "";

export const UNNAMED_PERSON = "someone";
export const UNNAMED_PERSON_START = "Someone";
export const ARCHIVED_BY_PERSON = "Archived by hand";
export const OTHERS_PAGE_REASON = "it changes a page another author wrote";

export const MEMORY_SUBTITLE =
  "A durable fact about your work that agents should carry into every session.";
export const PREFERENCES_UNSEEN = "nobody else sees them";

export const SENTENCE_RULE = "knowledge rule";
export const OWN_WORK_SHELF = "Your work";
export const OWN_RULE = "Your rule";
export const OWN_RULES = "your rules";
export const ASKED_FOR_BY_OWN = "Asked for by your rules";
export const NOT_A_FIT = "Not a fit?";
export const NOT_A_FIT_AFTER = " is not a fit";

export const FACT_LABEL = "Fact";
export const FACTS_LABEL = "Facts";
export const FACTS_MENU_LABEL = "Facts";
export const FACT_TITLE = "Fact";
export const FACTS_TITLE = "Facts";
export const FACT_NOUN = "fact";
export const FACTS_NOUN = "facts";
export const FACT_MASS = "facts";
