/** The `harbor.env` line that stops the local server's background jobs. */
export const LOCAL_JOBS_SWITCH = 'HARBOR_BACKGROUND_JOBS';

/** True when the person turned the background jobs off. */
export function localBackgroundJobsOff(): boolean {
  return process.env[LOCAL_JOBS_SWITCH]?.trim().toLowerCase() === 'off';
}

/** The start-log line that says what runs in the background and how to stop it. */
export const LOCAL_JOBS_NOTICE =
  '[edition] local: background jobs run inside this server, on this machine, while it is up: ' +
  'nightly and weekly clean-up of the knowledge graph (merge duplicates, settle conflicts, prune old logs, and retire unused rules if that setting is on), ' +
  'hourly labelling of new rules, and a daily recheck of websites you imported. ' +
  `To turn them off, add ${LOCAL_JOBS_SWITCH}=off to harbor.env, then run harbor local stop and harbor local.`;
