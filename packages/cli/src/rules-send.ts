// Sending a repo's agent-rules files to review: the question, the request and
// the summary line. Shared by `harbor init` and `harbor bind`, which is the
// command init names for every repo after the first. Which files go is
// `rules-import.ts`.

import { createInterface } from 'node:readline/promises';

import { importRepoRules, type RepoBinding } from './api.js';
import type { Endpoints } from './endpoints.js';
import { askNoByDefault } from './console-prompt.js';
import { findRulesFiles, MAX_RULES_FILES, OVER_CAP, SENT_BEFORE } from './rules-import.js';
import type { SpacePromptIo } from './space-choice.js';

/**
 * What `init` or `bind` did with the repo's own agent-rules files
 * (as proposals in review). `null`
 * when there was nothing to do: no bound repo, no tracked rules file, or
 * `--no-import-rules`.
 */
export interface RulesImportSummary {
  /** The files sent, or the files that were not sent when `notSent` says why. */
  readonly files: readonly string[];
  /**
   * Why nothing was sent: the person said no, or there was no terminal to ask
   * on (an agent's shell, CI, `--json`). `null` when the files went.
   */
  readonly notSent: 'declined' | 'no_terminal' | null;
  /** Rules now waiting in review, across every file. */
  readonly proposed: number;
  /** Rules live at once, across every file (the local edition). */
  readonly added: number;
  /** Rules the brain already held; nothing new was filed for them. */
  readonly alreadyKnown: number;
  /** Files this repo already sent; the server read none of them this time. */
  readonly alreadyImported: readonly string[];
  /** Sections or rules the server could not file. */
  readonly failed: number;
  /** The server read nothing because the repo is bound at workspace scope. */
  readonly refused: 'no_space' | null;
  /** The request itself failed. Printed, never thrown: see `sendRepoRules`. */
  readonly error: string | null;
  /**
   * The files went, and the wait for the server's answer ran out while it was
   * still reading them. Its rules land in review regardless; only the counts
   * are unknown.
   */
  readonly stillReading: boolean;
  /** Where the proposals wait. */
  readonly reviewUrl: string;
  /**
   * Rules files past this run's {@link MAX_RULES_FILES}, left for the next run.
   * Said, because a monorepo with 35 of them heard nothing about the other 25.
   */
  readonly leftOver: number;
  /**
   * Files the server read only the start of: the ones past its per-file rules
   * ceiling, the rules it did not read across them, and the ceiling itself
   * (`rulesRead`).
   */
  readonly cutShort: {
    readonly files: readonly string[];
    readonly notRead: number;
    readonly read: number;
  };
}

/**
 * The question before any rules file leaves the machine. Enter is no (decided
 * 2026-12-09): people press Enter to get through an install, and a yes copies
 * every section of the file into Harbor as live rules. Ctrl+C and a closed
 * stdin are no too, because nothing is sent unless someone typed yes.
 */
function sendRulesQuestion(files: readonly string[]): string {
  return (
    `This repo commits ${joinNames(files)}.\n` +
    `Add ${files.length === 1 ? 'its' : 'their'} rules to Harbor, so your agents get them in every\n` +
    'session? You can edit or remove any of them later. [y/N] '
  );
}

export async function askToSendRules(
  files: readonly string[],
  io: SpacePromptIo = { input: process.stdin, output: process.stderr }
): Promise<boolean> {
  const rl = createInterface({ input: io.input, output: io.output, terminal: io.terminal });
  try {
    rl.once('SIGINT', () => rl.close());
    const closed = new Promise<null>((resolve) => rl.once('close', () => resolve(null)));
    const yes = await askNoByDefault(
      (prompt) => Promise.race([rl.question(prompt), closed]),
      sendRulesQuestion(files)
    );
    if (yes === null) {
      io.output.write('\n');
      return false;
    }
    return yes;
  } finally {
    rl.close();
  }
}

/**
 * Whether `init` or `bind` should send this repo's rules files at all.
 *
 * - `--no-import-rules` (`false`): never.
 * - The local edition: only on `--import-rules` (`true`), never asked
 *   (decided 2026-12-09). The app reads every rules file where it is, so a
 *   copy in Harbor only repeats the file, shows as rules nobody wrote, and is
 *   then reported as written twice against its own file.
 * - Anywhere else: as before, `true` sends unasked and absent asks.
 */
export function shouldSendRepoRules(
  importRules: boolean | undefined,
  edition: 'local' | undefined
): boolean {
  if (importRules === false) return false;
  if (edition === 'local') return importRules === true;
  return true;
}

/**
 * Send the repo's tracked agent-rules files to review, once, and only with a yes. The server files
 * every rule as a proposal held for
 * a person, with the file and the quoted line as its source, and remembers the
 * file, so a later `init` or `bind` neither asks about it nor sends it again.
 *
 * Never throws. Hooks and config are already in place when
 * this runs, and a rules file that could not be sent costs one line in the
 * summary, not an install.
 */
export async function sendRepoRules(args: {
  readonly endpoints: Endpoints;
  readonly runnerToken: string;
  readonly workspaceId: string;
  readonly binding: RepoBinding;
  readonly repoRoot: string;
  /** `--import-rules` is `true` and sends unasked; absent asks. */
  readonly importRules: boolean | undefined;
  readonly confirm: (files: readonly string[]) => Promise<boolean | null>;
}): Promise<RulesImportSummary | null> {
  // A file this binding sent before is neither asked about nor sent: the
  // server would read none of it, and a question with one answer is noise.
  // Left out before the cap, so a repo past it reaches the next files.
  const found = findRulesFiles(args.repoRoot, {
    sentBefore: new Set(args.binding.rulesImportedPaths ?? []),
  });
  const sentBefore = found.skipped.filter((s) => s.reason === SENT_BEFORE).map((s) => s.path);
  if (found.files.length === 0 && sentBefore.length === 0) return null;
  const summary = {
    files: found.files.map((f) => f.path),
    notSent: null as RulesImportSummary['notSent'],
    proposed: 0,
    added: 0,
    alreadyKnown: 0,
    alreadyImported: [] as string[],
    failed: 0,
    refused: null as RulesImportSummary['refused'],
    error: null as string | null,
    stillReading: false,
    reviewUrl: new URL('/review', args.endpoints.webUrl).toString(),
    leftOver: found.skipped.filter((s) => s.reason === OVER_CAP).length,
    cutShort: { files: [] as string[], notRead: 0, read: 0 },
  };
  if (found.files.length === 0) return { ...summary, files: sentBefore, alreadyImported: sentBefore };
  if (args.importRules !== true) {
    const answer = await args.confirm(summary.files);
    if (answer !== true) {
      return { ...summary, notSent: answer === false ? 'declined' : 'no_terminal' };
    }
  }
  try {
    const result = await importRepoRules(
      args.endpoints.apiUrl,
      args.runnerToken,
      args.workspaceId,
      args.binding.id,
      found.files
    );
    for (const file of result.files) {
      if (file.status === 'already_imported') summary.alreadyImported.push(file.path);
      if (file.status !== 'imported') continue;
      summary.proposed += file.proposed;
      summary.added += file.added;
      summary.alreadyKnown += file.alreadyKnown + file.dismissedBefore;
      summary.failed += file.failed;
      const notRead = file.rulesNotRead ?? 0;
      if (notRead > 0) {
        summary.cutShort.files.push(file.path);
        summary.cutShort.notRead += notRead;
        summary.cutShort.read = Math.max(summary.cutShort.read, file.rulesRead ?? 0);
      }
    }
    return summary;
  } catch (err) {
    // Read off the error's parsed body (`ApiError.body`) by shape rather than
    // `instanceof`, so a second copy of the api module cannot hide the code.
    const body: unknown =
      err !== null && typeof err === 'object' ? (err as { body?: unknown }).body : null;
    const code =
      body !== null && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
    if (code === 'NO_SPACE') return { ...summary, refused: 'no_space' };
    if (code === 'TIMEOUT') return { ...summary, stillReading: true };
    return { ...summary, error: err instanceof Error ? err.message : String(err) };
  }
}

/** `CLAUDE.md`, `CLAUDE.md and AGENTS.md`, `CLAUDE.md, AGENTS.md and .cursorrules`. */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The summary's `rules` row. One line, and it always says what happened to the
 * files rather than only a count: "0 waiting" alone reads as a failure when the
 * brain simply knew every rule already. `command` is the one that sends them
 * again: `harbor init`, or `harbor bind` from `bind`.
 */
export function rulesLine(summary: RulesImportSummary, command = 'harbor init'): string {
  const from = joinNames(summary.files);
  if (summary.notSent === 'declined') {
    return `${from} not sent, as you chose. \`${command} --import-rules\` sends it later`;
  }
  if (summary.notSent === 'no_terminal') {
    return `${from} not sent: no terminal to ask on. \`${command} --import-rules\` sends it`;
  }
  const more =
    summary.leftOver > 0
      ? `; ${summary.leftOver} more rules ${summary.leftOver === 1 ? 'file' : 'files'} not sent yet: ` +
        `\`${command} --import-rules\` sends the next ${MAX_RULES_FILES}`
      : '';
  if (summary.stillReading) {
    return `${from} sent; still being read. Its rules reach your agents as it goes${more}`;
  }
  if (summary.error !== null) return `${from} not sent: ${summary.error}`;
  if (summary.refused === 'no_space') return `${from} not sent: this repo has no Space`;
  const cut = summary.cutShort;
  const failed =
    (summary.failed > 0
      ? `; ${summary.failed} ${summary.failed === 1 ? 'part' : 'parts'} could not be read`
      : '') +
    (cut.notRead > 0
      ? `; ${cut.notRead} ${cut.notRead === 1 ? 'rule' : 'rules'} past the first ${cut.read} in ` +
        `${joinNames(cut.files)} ${cut.notRead === 1 ? 'was' : 'were'} not read`
      : '');
  if (summary.added > 0) {
    const rules = summary.added === 1 ? 'rule' : 'rules';
    const waiting = summary.proposed > 0 ? `; ${summary.proposed} more waiting in review: ${summary.reviewUrl}` : '';
    return `${summary.added} ${rules} from ${from} added; your agents get them now${waiting}${failed}${more}`;
  }
  if (summary.proposed > 0) {
    const rules = summary.proposed === 1 ? 'rule' : 'rules';
    return `${summary.proposed} ${rules} from ${from} waiting in review: ${summary.reviewUrl}${failed}${more}`;
  }
  if (summary.alreadyImported.length === summary.files.length) {
    return `${from} sent to review before`;
  }
  if (summary.alreadyKnown > 0) {
    return `${from}: every rule is already in review or live${failed}${more}`;
  }
  return `${from}: no rules found${failed}${more}`;
}
