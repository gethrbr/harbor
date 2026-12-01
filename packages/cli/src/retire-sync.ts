// The one-time cleanup of what the retired background sync put on this machine:
// skills, documents, a pointer line naming them, and memory files. Recall serves
// the same rows now. This takes the old writes back once, then stamps a
// `sync-retired.json` file in Harbor's config directory.
//
// The manifest beside the files says they are ours; a file it does not list is a
// person's and is never touched. Skills and docs go only when the bytes still
// match the recorded digest, the pointer line only as the exact sentence we
// wrote, and memory files by their `team--*.md` prefix.
// Never throws: it runs inside `init`, `uninstall` and the daily job.

import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { DOCS_DIR, parseManifest } from './documents/manifest.js';
import {
  findManifestFile,
  readManifestFile,
  removeClaimedFile,
  removeManifestFiles,
} from './documents/manifest-file.js';
import { writeFileAtomic } from './lock.js';
import { harborDir } from './paths.js';
import {
  AGENT_ROOT,
  DOCS_ROOT,
  REPO_SKILL_DIR,
  SKILL_ROOT,
  type SurfaceAgentId,
} from './providers/surfaces.js';
import { readRepoRegistry } from './repos.js';

/** The launchd label and systemd unit the old job was scheduled under. */
export const LAUNCHD_LABEL = 'com.harbor.daemon';
export const SYSTEMD_UNIT = 'harbor-daemon';

/** The repo sentence the document sync added to a checkout's `CLAUDE.md` / `AGENTS.md`. */
export const POINTER_LINE =
  'Team documents are in `.claude/docs/`: read the relevant one when it applies.';

/** The heading of an agent file the sync created because none existed. */
const SHELL_HEADING = '# Agent instructions';

/** The global instruction file each agent reads; Cursor never got a home pointer. */
const HOME_AGENT_FILE: Record<SurfaceAgentId, string | null> = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  cursor: null,
};

/** Runs one command, reports whether it succeeded. Injected by tests. */
export type Runner = (argv: readonly string[]) => Promise<boolean>;

const execRunner: Runner = (argv) =>
  new Promise((resolve) => {
    execFile(argv[0]!, [...argv.slice(1)], (err) => resolve(err === null));
  });

export interface RetireSyncOptions {
  /** Test seam for `~`. */
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly run?: Runner;
  readonly now?: () => Date;
}

export interface KeptFile {
  readonly path: string;
  /** `edited`: the bytes do not match what we wrote. `unverifiable`: no digest was recorded. */
  readonly why: 'edited' | 'unverifiable';
}

export interface RetireSyncResult {
  /** `removed` when a scheduled job was found and taken off; `none` when there was none. */
  readonly job: 'removed' | 'none';
  /** Commands that did not succeed, printed verbatim so a person can run them. */
  readonly manual: readonly (readonly string[])[];
  /** Every skill, doc, manifest, memory and agent file removed, by path. */
  readonly removed: readonly string[];
  readonly kept: readonly KeptFile[];
  /** Files our pointer line was taken out of (and that otherwise stayed). */
  readonly pointerLinesRemoved: readonly string[];
}

/** `~/.harbor/sync-retired.json`: written once the cleanup has run. */
export function syncRetiredFile(): string {
  return join(harborDir(), 'sync-retired.json');
}

export async function syncRetired(): Promise<boolean> {
  return fsp
    .stat(syncRetiredFile())
    .then(() => true)
    .catch(() => false);
}

interface Tally {
  readonly removed: string[];
  readonly kept: KeptFile[];
  readonly pointers: string[];
  /** Steps that threw. Any at all and the stamp is not written, so the daily job retries. */
  readonly errors: string[];
}

/**
 * Take back everything the sync wrote, and the job that wrote it.
 *
 * The unload goes first, the job's files second, the stamp last. Deleting the
 * plist before `bootout` would leave a job that cannot be unloaded running with nothing
 * on disk to find it by. A job that is still loaded keeps its files and blocks the stamp,
 * so the daily job retries it, on Linux units as on macOS. There is no `daemon` verb, so
 * a tick that fires before this runs prints help and changes nothing.
 */
export async function retireSync(opts: RetireSyncOptions = {}): Promise<RetireSyncResult> {
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const run = opts.run ?? execRunner;
  const tally: Tally = { removed: [], kept: [], pointers: [], errors: [] };

  const job = await findJob(home, platform);
  const manual = job.found ? await stopJob(home, platform, opts.uid, run) : [];
  if (job.found && manual.length === 0 && platform === 'darwin') tally.removed.push(launchAgentPath(home));

  for (const agent of Object.keys(AGENT_ROOT) as SurfaceAgentId[]) {
    await safely(tally, () => clearSkillRoot(SKILL_ROOT[agent](home), tally));
    await safely(tally, () => clearManagedDir(DOCS_ROOT[agent](home), tally));
    await safely(tally, () => removeHomePointer(agent, home, tally));
  }

  for (const entry of await readRepoRegistry()) {
    await safely(tally, () => clearRepo(entry.path, tally));
  }

  await safely(tally, () => removeFacts(home, tally));

  for (const name of ['daemon.json', 'daemon.log']) {
    const path = join(harborDir(), name);
    if (await exists(path)) {
      await safely(tally, () => fsp.rm(path, { force: true }));
      tally.removed.push(path);
    }
  }

  // Not stamped while anything failed, a job still loaded included: the daily job
  // runs the cleanup again until a run is clean. An edited file kept on purpose is not
  // a failure.
  if (tally.errors.length === 0 && manual.length === 0) {
    await safely(tally, async () => {
      await fsp.mkdir(harborDir(), { recursive: true, mode: 0o700 });
      await writeFileAtomic(
        syncRetiredFile(),
        `${JSON.stringify(
          {
            retiredAt: (opts.now ?? ((): Date => new Date()))().toISOString(),
            removed: tally.removed.length,
            kept: tally.kept.length,
          },
          null,
          2
        )}\n`
      );
    });
  }

  return {
    job: job.found && manual.length === 0 ? 'removed' : 'none',
    manual,
    removed: tally.removed,
    kept: tally.kept,
    pointerLinesRemoved: tally.pointers,
  };
}

async function safely(tally: Tally, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err) {
    // One unreadable directory must not stop the rest of the cleanup.
    tally.errors.push(err instanceof Error ? err.message : String(err));
  }
}

async function exists(path: string): Promise<boolean> {
  return fsp
    .lstat(path)
    .then(() => true)
    .catch(() => false);
}

function launchAgentPath(home: string): string {
  return join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

function systemdUnitPaths(home: string): readonly string[] {
  const dir = join(home, '.config', 'systemd', 'user');
  return [join(dir, `${SYSTEMD_UNIT}.timer`), join(dir, `${SYSTEMD_UNIT}.service`)];
}

/** Whether a job's files are on disk. Nothing is deleted until `stopJob` has unloaded it. */
async function findJob(home: string, platform: NodeJS.Platform): Promise<{ readonly found: boolean }> {
  if (platform === 'darwin') return { found: await exists(launchAgentPath(home)) };
  if (platform === 'linux') {
    const found = await Promise.all(systemdUnitPaths(home).map(exists));
    return { found: found.some(Boolean) };
  }
  return { found: false };
}

/**
 * Unload the job, then delete its files. Returns the commands that failed, for a person
 * to run; any at all means the job may still be scheduled and its files were kept.
 */
async function stopJob(
  home: string,
  platform: NodeJS.Platform,
  uid: number | undefined,
  run: Runner
): Promise<readonly (readonly string[])[]> {
  if (platform === 'darwin') {
    const target = `gui/${uid ?? process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`;
    const bootout = ['launchctl', 'bootout', target];
    // `bootout` also fails for a job that is not loaded (a plist left behind after a
    // reboot that never loaded it, or a run that unloaded it and died before the rm).
    // `print` failing too is what confirms nothing is scheduled, so the plist can go;
    // without it such a machine would retry, and print the command, every day forever.
    if (!(await run(bootout)) && (await run(['launchctl', 'print', target]))) return [bootout];
    const removed = await fsp
      .rm(launchAgentPath(home), { force: true })
      .then(() => true)
      .catch(() => false);
    // An unloaded job whose plist could not be deleted loads again at the next login.
    return removed ? [] : [['rm', launchAgentPath(home)]];
  }
  if (platform === 'linux') {
    const disable = ['systemctl', '--user', 'disable', '--now', `${SYSTEMD_UNIT}.timer`];
    // The units stay when the timer could not be stopped: deleted, the next run would
    // find no job and never try again while the timer kept ticking until reboot.
    if (!(await run(disable))) return [disable];
    for (const path of systemdUnitPaths(home)) {
      await fsp.rm(path, { force: true }).catch(() => undefined);
    }
    await run(['systemctl', '--user', 'daemon-reload']);
  }
  return [];
}

/**
 * Remove what one managed directory's manifest claims, then the manifest, then the
 * directory if nothing else is left in it.
 *
 * `removeClaimedFile` is the same check every writer used: the file's folder must
 * resolve inside `dir`, a symlink or directory is never ours, and the bytes must
 * match the recorded digest. A file with no digest is kept, never guessed at.
 */
async function clearManagedDir(dir: string, tally: Tally): Promise<void> {
  if ((await findManifestFile(dir)) === null) return;
  const raw = await readManifestFile(dir);
  if (raw === null) return;
  const manifest = parseManifest(raw);

  const emptied = new Set<string>();
  for (const file of manifest.files) {
    const target = join(dir, file);
    const present = await exists(target);
    // One file that cannot be read must not stop the rest of the manifest.
    let outcome: Awaited<ReturnType<typeof removeClaimedFile>>;
    try {
      outcome = await removeClaimedFile(dir, file, manifest.hashes);
    } catch (err) {
      tally.errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (outcome === 'removed') {
      if (present) tally.removed.push(target);
      if (file.includes('/')) emptied.add(join(dir, dirname(file)));
      continue;
    }
    if (!present) continue;
    tally.kept.push({
      path: target,
      why: outcome === 'forked' ? 'edited' : 'unverifiable',
    });
  }

  for (const sub of emptied) {
    await fsp.rmdir(sub).catch(() => undefined);
  }
  await removeManifestFiles(dir);
  // `rmdir` refuses a directory that still holds anything, which is the rule we want.
  await fsp.rmdir(dir).catch(() => undefined);
}

/**
 * A skills root, under both layouts the writers used.
 *
 * One manifest for the root at home, one per skill folder in a checkout
 * (`<repo>/.claude/skills/<slug>/.harbor-managed`). Reading only the root's would
 * miss every repo skill.
 */
async function clearSkillRoot(dir: string, tally: Tally): Promise<void> {
  await clearManagedDir(dir, tally);
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    await safely(tally, () => clearManagedDir(join(dir, entry.name), tally));
  }
  await fsp.rmdir(dir).catch(() => undefined);
}

/** `~/…` when under this home, the absolute path otherwise: how the sentence spelled it. */
function displayDocsDir(docsDir: string, home: string): string {
  const prefix = home.endsWith('/') ? home : `${home}/`;
  return docsDir.startsWith(prefix) ? `~/${docsDir.slice(prefix.length)}/` : `${docsDir}/`;
}

/** The home sentence the document sync wrote into an agent's global instruction file. */
export function homePointerLine(docsDir: string, home: string): string {
  return `Your team's documents are in \`${displayDocsDir(docsDir, home)}\`: read the relevant one when it applies.`;
}

async function removeHomePointer(agent: SurfaceAgentId, home: string, tally: Tally): Promise<void> {
  const name = HOME_AGENT_FILE[agent];
  if (name === null) return;
  await removeLine(
    join(AGENT_ROOT[agent](home), name),
    homePointerLine(DOCS_ROOT[agent](home), home),
    true,
    tally
  );
}

/**
 * Take one exact line out of a file a person owns.
 *
 * The inverse of the append that wrote it: `\n\n<line>\n` at the end of the file.
 * The line goes with the one blank line before it, and the rest of the file is left
 * byte for byte. Only when it was the last thing in the file is the end trimmed to one
 * newline, the ending most files had before the append. A file left holding nothing but
 * the shell we created is deleted, since it never existed before the sync made it.
 */
async function removeLine(
  path: string,
  line: string,
  shellIsOurs: boolean,
  tally: Tally
): Promise<void> {
  const current = await fsp.readFile(path, 'utf8').catch(() => null);
  if (current === null) return;
  const lines = current.split('\n');
  let index = lines.findIndex((entry) => entry.trim() === line);
  if (index === -1) return;
  let atEnd = false;
  while (index !== -1) {
    atEnd = lines.slice(index + 1).every((entry) => entry.trim() === '');
    const start = index > 0 && lines[index - 1]?.trim() === '' ? index - 1 : index;
    lines.splice(start, index - start + 1);
    index = lines.findIndex((entry) => entry.trim() === line);
  }

  const joined = lines.join('\n');
  const rebuilt = atEnd ? joined.replace(/\n+$/, '\n') : joined;
  if (shellIsOurs && (rebuilt.trim() === '' || rebuilt.trim() === SHELL_HEADING)) {
    await fsp.unlink(path);
    tally.removed.push(path);
    return;
  }
  await writeFileAtomic(path, rebuilt, { mode: 'preserve' });
  tally.pointers.push(path);
}

/** Whether `dir` resolves inside `root`: a `.claude` linked elsewhere is not the repo's to clear. */
async function staysInside(root: string, dir: string): Promise<boolean> {
  const [realRoot, realDir] = await Promise.all([
    fsp.realpath(root).catch(() => null),
    fsp.realpath(dir).catch(() => null),
  ]);
  if (realRoot === null || realDir === null) return false;
  return realDir === realRoot || realDir.startsWith(realRoot + sep);
}

async function clearRepo(repoPath: string, tally: Tally): Promise<void> {
  if (!(await exists(repoPath))) return;
  const docs = join(repoPath, DOCS_DIR);
  if ((await exists(docs)) && (await staysInside(repoPath, docs))) {
    await safely(tally, () => clearManagedDir(docs, tally));
  }
  for (const relative of new Set(Object.values(REPO_SKILL_DIR))) {
    const dir = join(repoPath, relative);
    if (!(await exists(dir)) || !(await staysInside(repoPath, dir))) continue;
    await safely(tally, () => clearSkillRoot(dir, tally));
  }
  // `AGENTS.md` is the only agent file the sync ever created in a repo. A committed link
  // that leads out of the checkout is not the repo's file to edit.
  for (const [name, shellIsOurs] of [['AGENTS.md', true], ['CLAUDE.md', false]] as const) {
    const path = join(repoPath, name);
    if (!(await staysInside(repoPath, path))) continue;
    await safely(tally, () => removeLine(path, POINTER_LINE, shellIsOurs, tally));
  }
}

/**
 * Every `team--*.md` in every Claude Code project's memory folder.
 *
 * Every project, not only the registered checkouts. `repos.json` loses entries
 * (a worktree removed, a checkout moved) while the memory folder keyed by that path
 * stays, and the prefix is the whole ownership rule here. Claude Code's own files
 * beside them (`MEMORY.md`, the person's memories) are never touched.
 */
async function removeFacts(home: string, tally: Tally): Promise<void> {
  const projects = join(home, '.claude', 'projects');
  const entries = await fsp.readdir(projects).catch(() => [] as string[]);
  for (const entry of entries) {
    const memoryDir = join(projects, entry, 'memory');
    const names = await fsp.readdir(memoryDir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith('team--') || !name.endsWith('.md')) continue;
      const path = join(memoryDir, name);
      await safely(tally, async () => {
        await fsp.unlink(path);
        tally.removed.push(path);
      });
    }
  }
}

/**
 * One line for a command's summary.
 *
 * The kept files are named, never counted away: a person who edited a synced
 * document has to know it is still there and is now theirs.
 */
export function describeRetirement(result: RetireSyncResult): readonly string[] {
  const lines: string[] = [];
  const files = result.removed.length + result.pointerLinesRemoved.length;
  if (result.job === 'none' && files === 0 && result.kept.length === 0) return lines;
  const parts = [
    ...(result.job === 'removed' ? ['the background sync job'] : []),
    ...(files > 0 ? [`${files} file${files === 1 ? '' : 's'} it wrote`] : []),
  ];
  if (parts.length > 0) lines.push(`Removed ${parts.join(' and ')} (it is retired).`);
  for (const kept of result.kept) {
    lines.push(
      kept.why === 'edited'
        ? `  kept ${kept.path}: edited since we wrote it, so it is yours now`
        : `  kept ${kept.path}: no record of what we wrote, so it is left alone`
    );
  }
  for (const argv of result.manual) {
    lines.push(`  Could not unload the job. Run: ${argv.join(' ')}`);
  }
  return lines;
}
