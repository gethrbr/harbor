export const REPO_MARKER_PATH = '.harbor/repo.json';

/**
 * The line agents that read nothing else get. Tool names, not a vendor's
 * spelling of them: every agent that loads the server sees these two.
 */
export const AGENTS_MD_LINE =
  "Before starting a task, search Harbor with `harbor_get_knowledge` for this team's conventions and past work, and save what you learn with `harbor_record_learning`.";
