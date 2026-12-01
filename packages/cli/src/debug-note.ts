// The cause of a failure a command carries on past on purpose (a soft read that only
// changes a line). Silent by default; `--debug`, the flag that already prints a failed
// command's stack (`index.ts` `reportError`), shows it on stderr.

/** Print why `what` was skipped, when the person ran with `--debug`. */
export function debugNote(what: string, err: unknown, argv: readonly string[] = process.argv): void {
  if (!argv.includes('--debug')) return;
  const cause = err instanceof Error ? err.message : String(err);
  process.stderr.write(`harbor (debug): ${what} skipped: ${cause}\n`);
}
