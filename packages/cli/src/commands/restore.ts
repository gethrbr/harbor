// `harbor restore`: put an agent's file back as it was, from the versions
// Harbor keeps on this Mac before every change it makes (`knowledge/versions.ts`).
//
// Undo on History takes one change back while the file still holds what
// Harbor wrote. Restore works whatever happened since: a bug that emptied the
// file, an edit made later by the person or an agent. What the file holds now
// is always kept first, so a restore can itself be taken back with
// `harbor restore <that version>`. Nothing here needs the server, except
// naming a change by its History id.

import { isAbsolute, resolve } from 'node:path';

import { signedInSession } from '../console-api.js';
import { age, capped, ConsoleUsageError, findById, plural } from '../console-format.js';
import { askYes } from '../console-prompt.js';
import { recordsFor, restoreKept, VersionStoreError } from '../knowledge/apply/apply.js';
import { historyEntries, type HistoryEntry } from '../knowledge/app-api.js';
import {
  findVersion,
  listVersions,
  sameAsNow,
  versionAt,
  versionKey,
  versionsForChange,
  type Version,
} from '../knowledge/versions.js';
import type { Endpoints } from '../endpoints.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export const RESTORE_USAGE = [
  'harbor restore                           every version Harbor kept, newest first',
  'harbor restore --file <path>             the versions of one file',
  'harbor restore <version>                 put a file back as that version holds it',
  'harbor restore --file <path> --at <time> put a file back as it was at that time',
  'harbor restore <change>                  put back every file of one History change',
  '                                         as it was before the change',
].join('\n');

/** What this command reads, swapped by tests. */
export interface RestoreDeps {
  /** History, to name a change by its id; null when not signed in. */
  readonly history: () => Promise<readonly HistoryEntry[] | null>;
  readonly show: (text: string) => void;
}

export function systemRestoreDeps(endpoints: Endpoints): RestoreDeps {
  return {
    history: async () => {
      try {
        return await historyEntries(await signedInSession(endpoints));
      } catch {
        // Not signed in, or the app is down: a History id cannot be read, and
        // a version id or a file still can.
        return null;
      }
    },
    show: (text) => process.stderr.write(`${printableLines(text)}\n`),
  };
}

export interface RestoreOptions {
  /** Words after the verb: a version or change id, and the values of `--file` and `--at` written apart. */
  readonly args: readonly string[];
  /** `--file`: a path, or true when its path is the next word. */
  readonly file: string | true | undefined;
  /** `--at`: a time or a version id, or true when it is the next word. */
  readonly at: string | true | undefined;
  readonly all: boolean;
  readonly yes: boolean;
  readonly interactive: boolean;
  readonly cwd: string;
  readonly io?: SpacePromptIo;
  readonly deps: RestoreDeps;
}

/** One file put back. */
export interface RestoredFile {
  readonly path: string;
  /** The version now in place, and when it was kept. */
  readonly version: string;
  readonly from: string;
  /** What the file held just before, kept: `harbor restore <previous>` takes this back. */
  readonly previous: string;
  /** The file was edited after Harbor's change, before this restore. */
  readonly changedSince: boolean;
  /** It already held this version; nothing was written. */
  readonly alreadyThere: boolean;
}

export type RestoreResult =
  | { readonly action: 'list'; readonly file: string | null; readonly versions: readonly Version[] }
  | {
      readonly action: 'restore';
      /** `restored`: every file back. `declined`: the person said no. `failed`: see message; files listed in `files` were put back. */
      readonly outcome: 'restored' | 'declined' | 'failed';
      readonly files: readonly RestoredFile[];
      readonly message: string;
    };

/** The value of `--file` or `--at`, written `--file=x` or `--file x`. */
function flagValue(value: string | true | undefined, words: string[], name: string): string | null {
  if (value === undefined) return null;
  if (typeof value === 'string') return value;
  const next = words.shift();
  if (next === undefined || next.trim() === '') throw new ConsoleUsageError(`--${name} needs a value. ${RESTORE_USAGE.split('\n')[0]}`);
  return next;
}

/** What one version is, in a few words. */
function kindWords(version: Version): string {
  if (version.kind === 'absent') return 'not there';
  if (version.kind === 'folder') return plural(version.files?.length ?? 0, 'file');
  return `${(version.size ?? 0).toLocaleString('en-US')} bytes`;
}

/** The short id a person types: the version's last 8 characters. */
export function shortVersion(version: Version): string {
  return version.id.slice(-8);
}

/** The versions to put back for a positional id: a version, a local change, or a History change. */
async function versionsNamed(id: string, deps: RestoreDeps): Promise<{ versions: Version[]; after: Map<string, string | null> }> {
  const none = new Map<string, string | null>();
  // A version id, whole or its last 8 characters.
  try {
    return { versions: [await findVersion(id)], after: none };
  } catch (err) {
    if (!(err instanceof VersionStoreError)) throw err;
  }
  // A change: the versions kept just before it, with what Harbor wrote in it.
  const before = (version: Version): boolean => version.reason === 'before Harbor changed it';
  const local = (await versionsForChange(id)).filter(before);
  if (local.length > 0) return { versions: local, after: none };
  const entries = await deps.history();
  if (entries === null) {
    throw new ConsoleUsageError(
      `No version or change ${id} on this computer, and Harbor could not read History to look it up. See the versions with harbor restore.`
    );
  }
  const entry = findById(entries, id, 'version or change', 'harbor restore');
  const record = (await recordsFor(entry.changes))[0];
  if (record === undefined) {
    throw new ConsoleUsageError(
      'That change wrote no files on this computer, or Harbor kept no copy of them. See what it kept with harbor restore.'
    );
  }
  const versions = (await versionsForChange(record.id)).filter(before);
  if (versions.length === 0) {
    throw new ConsoleUsageError(
      'Harbor made that change before it kept versions, so it has no copy of the files. harbor history undo may still take it back.'
    );
  }
  return { versions, after: new Map(record.restore.map((entry) => [entry.path, entry.afterSha])) };
}

/** Put the versions back, one by one, after asking. */
async function putBack(
  versions: readonly Version[],
  after: ReadonlyMap<string, string | null>,
  opts: RestoreOptions
): Promise<RestoreResult> {
  const lines: string[] = [];
  for (const version of versions) {
    const same = await sameAsNow(version);
    const what = version.kind === 'absent' ? `take ${printable(version.path)} away (it was not there ${age(version.at)})` : `put back ${printable(version.path)} as it was ${age(version.at)} (${kindWords(version)})`;
    lines.push(same ? `  ${printable(version.path)} already holds that version: nothing to do.` : `  Harbor will ${what}.`);
  }
  if (!opts.yes) {
    if (!opts.interactive) {
      return {
        action: 'restore',
        outcome: 'failed',
        files: [],
        message: `Nothing was restored: there is no terminal to ask in. To go ahead, run the same command with --yes.`,
      };
    }
    opts.deps.show([...lines, '  What each file holds now is kept first, so this can be taken back.'].join('\n'));
    if (!(await askYes('Restore?', opts.io))) {
      return { action: 'restore', outcome: 'declined', files: [], message: 'Nothing was restored: you said no.' };
    }
  }
  const files: RestoredFile[] = [];
  for (const version of versions) {
    const afterSha = after.get(version.path);
    try {
      const done = await restoreKept(version, afterSha === undefined ? undefined : { sha: afterSha });
      files.push({
        path: version.path,
        version: version.id,
        from: version.at,
        previous: done.previous.id,
        changedSince: done.changedSince,
        alreadyThere: done.alreadyThere,
      });
    } catch (err) {
      const back = files.length === 0 ? 'Nothing was restored.' : `These were restored before it: ${files.map((file) => printable(file.path)).join(', ')}.`;
      return {
        action: 'restore',
        outcome: 'failed',
        files,
        message: `Could not restore ${printable(version.path)}: ${printable((err as Error).message)} ${back}`,
      };
    }
  }
  return { action: 'restore', outcome: 'restored', files, message: restoredWords(files) };
}

function restoredWords(files: readonly RestoredFile[]): string {
  return files
    .map((file) => {
      if (file.alreadyThere) return `${printable(file.path)} already held that version; nothing was written.`;
      const since = file.changedSince ? ' It had been edited since Harbor changed it; that edit is kept too.' : '';
      return `Restored ${printable(file.path)} as it was ${age(file.from)}.${since} To take this back: harbor restore ${file.previous.slice(-8)}`;
    })
    .join('\n');
}

export async function runRestore(opts: RestoreOptions): Promise<RestoreResult> {
  const words = [...opts.args];
  const fileWord = flagValue(opts.file, words, 'file');
  const atWord = flagValue(opts.at, words, 'at');
  const file = fileWord === null ? null : isAbsolute(fileWord) ? fileWord : resolve(opts.cwd, fileWord);
  const id = words.shift() ?? null;
  if (words.length > 0) throw new ConsoleUsageError(RESTORE_USAGE);

  if (file !== null) {
    if (id !== null) throw new ConsoleUsageError(RESTORE_USAGE);
    if (atWord === null) return { action: 'list', file, versions: await listVersions(file) };
    const asTime = Date.parse(atWord);
    let version: Version | null;
    if (Number.isNaN(asTime)) {
      version = await findVersion(atWord).catch(() => null);
      if (version !== null && version.key !== versionKey(file)) {
        throw new ConsoleUsageError(`Version ${atWord} is of ${version.path}, not of ${file}.`);
      }
    } else {
      version = await versionAt(file, new Date(asTime));
    }
    if (version === null) {
      throw new ConsoleUsageError(`Harbor kept no version of ${file} from that time. See them with harbor restore --file ${file}`);
    }
    return putBack([version], new Map(), opts);
  }
  if (atWord !== null) throw new ConsoleUsageError(`--at needs --file <path>. ${RESTORE_USAGE.split('\n')[3]}`);
  if (id === null) return { action: 'list', file: null, versions: await listVersions() };
  const named = await versionsNamed(id, opts.deps);
  return putBack(named.versions, named.after, opts);
}

export function renderRestore(result: RestoreResult, options: { readonly all?: boolean } = {}): string {
  if (result.action === 'restore') return printableLines(result.message);
  if (result.versions.length === 0) {
    return result.file === null
      ? 'Harbor has kept no versions yet. It keeps one before every change it makes to an agent file.'
      : `Harbor has kept no versions of ${printable(result.file)}.`;
  }
  const { shown, more } = capped(result.versions, options.all === true, 'Newest first');
  const ageWidth = Math.max(...shown.map((version) => age(version.at).length));
  const lines = shown.map(
    (version) =>
      `  ${shortVersion(version)}  ${age(version.at).padEnd(ageWidth)}  ${result.file === null ? `${printable(version.path)}  ` : ''}${kindWords(version)}  ${printable(version.reason)}`
  );
  return printableLines(
    [
      `${plural(result.versions.length, 'version')}${result.file === null ? '' : ` of ${printable(result.file)}`}, newest first.`,
      '',
      ...lines,
      ...(more === null ? [] : [more]),
      '',
      'Put one back:  harbor restore <version>',
    ].join('\n')
  );
}

export function restoreExitCode(result: RestoreResult): number {
  return result.action === 'restore' && result.outcome !== 'restored' ? 1 : 0;
}
