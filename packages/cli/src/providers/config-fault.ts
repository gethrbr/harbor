// One agent config file we cannot read, said in a way somebody can act on. The
// error names the full path and the repair, because a Claude Code install has
// four files called `settings.json`.
//
// `ConfigParseError` is thrown by the pure string transforms (`mergeHooks`,
// `removeMcpServer`), which get bytes and a label, never a path.
// `ConfigUnreadableError` is what the file-level operations rethrow, with the
// path and the sentence a person needs. The parse error keeps the transform's
// own message, which the provider suites assert.

import { displayPath } from '../paths.js';

/**
 * A config file's bytes could not be turned into the shape we write into.
 *
 * Thrown by the pure transforms, which know a LABEL (`settings.json`) and not a
 * path. The file-level callers sharpen it - see {@link ConfigUnreadableError}.
 */
export class ConfigParseError extends Error {
  readonly label: string;

  constructor(label: string, message: string) {
    super(message);
    this.name = 'ConfigParseError';
    this.label = label;
  }
}

/** The advice, in one place, because three providers give the same advice. */
function repairAdvice(path: string): string {
  return (
    `Harbor reads ${displayPath(path)} to install itself, and it will not rewrite a file it\n` +
    `cannot parse. Fix it (a stray comment and a truncated write are the two common\n` +
    `causes), or move it aside and let the agent write a fresh one, then try again.`
  );
}

/**
 * A named file on disk we could not read, with the repair.
 *
 * Carries `path` as a field rather than only inside the message, so `init`'s
 * preflight can list several of them without scraping its own error strings.
 */
export class ConfigUnreadableError extends Error {
  readonly path: string;
  readonly detail: string;

  constructor(path: string, detail: string) {
    super(`${displayPath(path)}: ${detail}\n\n${repairAdvice(path)}`);
    this.name = 'ConfigUnreadableError';
    this.path = path;
    this.detail = detail;
  }
}

/**
 * Turn whatever a transform threw into an error that names the file.
 *
 * Type-driven, never a match on the message text. Only a
 * `ConfigParseError` is upgraded; an `EACCES`, a lock failure or a bug in our
 * own code propagates untouched, because relabelling those as *"fix your
 * config"* would send somebody to edit a file that is perfectly fine.
 */
export function withConfigPath(path: string, error: unknown): unknown {
  return error instanceof ConfigParseError
    ? new ConfigUnreadableError(path, error.message)
    : error;
}

/** One unreadable config, as the preflight collects them. */
export interface ConfigFault {
  readonly path: string;
  readonly detail: string;
}

/**
 * Every fault in one message, for the check that runs before `init` writes.
 *
 * It says what did not happen, and that sentence is the point. An `init`
 * that stops here has minted nothing, bound nothing and written nothing, so the
 * reader is looking at a machine in exactly the state it was in a second ago,
 * and they have no way to know it unless we say so.
 */
export function describeConfigFaults(faults: readonly ConfigFault[]): string {
  const lines = ['harbor init stopped before changing anything.', ''];
  for (const fault of faults) {
    lines.push(`  ${displayPath(fault.path)}: ${fault.detail}`);
  }
  lines.push(
    '',
    repairAdvice(faults[0]?.path ?? ''),
    '',
    'Nothing was installed, no credential was created and no repo was bound.'
  );
  return lines.join('\n');
}

/** The preflight's own error, so `index.ts` prints the message and no stack. */
export class AgentConfigsUnreadableError extends Error {
  readonly faults: readonly ConfigFault[];

  constructor(faults: readonly ConfigFault[]) {
    super(describeConfigFaults(faults));
    this.name = 'AgentConfigsUnreadableError';
    this.faults = faults;
  }
}
