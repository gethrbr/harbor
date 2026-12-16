// Installs the hook scripts under `~/.harbor/bin/`, a path that stays valid
// wherever the CLI or an app bundle lives. A hook whose command does not
// resolve fails silently, so a vendor config must never point into a package
// directory or an npx cache. Scripts are copied (or hardlinked in the compiled
// build), never symlinked, for the same reason.

import {
  chmod,
  copyFile,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bakedVersion, isCompiledBinary } from './build-info.js';
import { settleCliRelease } from './cli-release.js';
import { hooksBinDir, hooksLinkedFromFile } from './paths.js';
import {
  HOOK_CAPTURE_BASENAME,
  HOOK_COMPACT_BASENAME,
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  windowsHookName,
  type HookPaths,
} from './providers/claude.js';

/**
 * Entry scripts plus every shared module they import.
 *
 * A `_module.mjs` missing from this list breaks every installed hook: the
 * source tree has the file next to its importer, but `~/.harbor/bin/` has only
 * what is listed here, so the hook dies with `ERR_MODULE_NOT_FOUND` before its
 * first try/catch. `hook-install-closure.test.ts` derives the import graph and
 * checks this list against it.
 */
export const HOOK_FILES: readonly string[] = [
  // `_shared.mjs` re-exports the modules after it, so every hook imports all of them.
  '_shared.mjs',
  '_home.mjs',
  '_host.mjs',
  '_credentials.mjs',
  '_origin.mjs',
  '_http.mjs',
  '_lock.mjs',
  '_markers.mjs',
  '_capture-pass.mjs',
  '_session-work.mjs',
  '_transcript.mjs',
  '_live-changes.mjs',
  '_capture-hints.mjs',
  // What the person typed apart from a chat the Threads page carried into the message.
  '_carried.mjs',
  '_citations.mjs',
  '_context-loss.mjs',
  '_session-read.mjs',
  '_recall-outcomes.mjs',
  '_repo-state.mjs',
  '_edition.mjs',
  '_recall.mjs',
  '_lookup.mjs',
  '_resolve-command.mjs',
  // Paths the way the machine spells them (Windows drives, `USERPROFILE`). The resolver and
  // every guardrail arm import it at module scope, so a missing copy is an import error on
  // every tool call.
  '_os-path.mjs',
  '_guardrail.mjs',
  // The `targetClass` predicate. `_guardrail.mjs` imports it at module scope, so
  // omitting it here is an ERR_MODULE_NOT_FOUND on every Bash call of every install.
  '_target-class.mjs',
  // The file arm. Imported at module scope by `session-toolcontext.mjs`, so it is
  // a hard dependency of the hook rather than an optional extra: a missing copy is
  // an import error on every tool call, not a degraded feature.
  '_file-guardrail.mjs',
  // The MCP arm, imported at module scope by `session-toolcontext.mjs` for the same
  // reason the file arm is: a missing copy is an import error on every tool call.
  '_mcp-guardrail.mjs',
  // The leak catch, imported at module scope by
  // `session-toolcontext.mjs`: a missing copy is an import error on every tool call.
  '_leak-catch.mjs',
  // Harbor Guard rule B, approved MCP servers, and the identity code it shares with
  // `harbor scan`. `_mcp-guardrail.mjs` imports the first at module scope and it imports the
  // second, so a missing copy of either is an import error on every tool call.
  '_mcp-approved.mjs',
  '_mcp-identity.mjs',
  // The ask before a pay-per-use command: the on-machine check and the
  // synced rule for it. Both imported at module scope by `session-toolcontext.mjs`, so a
  // missing copy is an import error on every tool call.
  '_spend-command.mjs',
  '_action-command.mjs',
  // The opt-in local log of what the action check saw, imported by `session-toolcontext.mjs`.
  '_action-shadow.mjs',
  '_action-rules.mjs',
  // The first-turn line naming a guardrail that was turned on. Imported at module
  // scope by `session-context.mjs`, so a missing copy is an import error on every prompt.
  '_guardrail-announce.mjs',
  // Every line that prints text Harbor did not write cleans it here
  // `_receipt.mjs` and `_session-row.mjs` import it at module scope, so a missing
  // copy is an import error on every prompt, tool call, Stop and SessionEnd.
  '_printable.mjs',
  '_receipt.mjs',
  '_upgrade.mjs',
  // Starts `harbor daily` once a day. Imported at module scope by `session-context.mjs`,
  // so a missing copy is an import error on every prompt.
  '_daily.mjs',
  // Starts the local app again when it is down. Imported at module scope by
  // `session-context.mjs`, so a missing copy is an import error on every prompt.
  '_local-start.mjs',
  // The local app's Review nudge on a session's first prompt. Imported at module scope
  // by `session-context.mjs`, so a missing copy is an import error on every prompt.
  '_review-waiting.mjs',
  // Arm in a minute. `session-toolcontext.mjs` imports the refresh at module scope and the
  // refresh imports the projection it shares with `guardrail-sync.ts`, so a missing copy of
  // either is an import error on every tool call.
  '_guardrail-refresh.mjs',
  '_guardrail-sync.mjs',
  // The citation report every turn's end sends. Three hooks import it at module scope
  // (`session-capture.mjs`, `session-report.mjs`, `session-context.mjs`), so a missing copy is
  // an import error in all three.
  '_citation-report.mjs',
  // The fire queue's engine. `session-capture.mjs` imports it at module scope to
  // send fires at Stop, so a missing copy is an import error on every Stop.
  '_fire-drain.mjs',
  // Harbor Handoffs. `session-context.mjs` and `session-capture.mjs` import it at module
  // scope, so a missing copy is an import error on every prompt and every Stop.
  '_handoff.mjs',
  // "Where you left off", read off the handoff snapshots. `session-context.mjs` imports it
  // at module scope, so a missing copy is an import error on every prompt.
  '_left-off.mjs',
  // The note to an agent whose commands end with its answer (Harbor Code's Antigravity).
  // `session-context.mjs` imports it at module scope, so a missing copy is an import error
  // on every prompt.
  '_one-turn.mjs',
  '_title.mjs',
  // The work a compaction drops (plan, files, asks). `session-context.mjs` and
  // `_left-off.mjs` import it at module scope, so a missing copy is an import error on every prompt.
  '_kept-work.mjs',
  // The turn check. `session-capture.mjs` imports it at module scope, so a missing copy is
  // an import error on every Stop.
  '_turn-check.mjs',
  // The session row's reporter. Four hooks import it at module scope, so a missing
  // copy is an import error on every prompt, tool call, Stop and SessionEnd.
  '_session-row.mjs',
  // Recall for subagents. `session-context.mjs` and the citation
  // report import it at module scope, so a missing copy is an import error on every
  // prompt, Stop and SessionEnd.
  '_subagent.mjs',
  // The spoken-rule detector and the classifier
  // weights it imports. `session-context.mjs` and `session-capture.mjs` import the
  // detector at module scope, so a missing copy of either is an import error on every
  // prompt and every Stop.
  '_spoken-rule.mjs',
  '_rule-weights.mjs',
  // Gemini CLI's capture ask, carried to the next prompt. `session-capture.mjs` and
  // `session-context.mjs` import it at module scope, so a missing copy is an import
  // error on every prompt and every Stop, on every host.
  '_deferred-capture.mjs',
  // The correction report. `session-context.mjs` imports it
  // at module scope, so a missing copy is an import error on every prompt.
  '_correction.mjs',
  // The guardrail refusal codes and allow-once. `_guardrail.mjs`
  // and `session-toolcontext.mjs` import it at module scope, so a missing copy is an
  // import error on every tool call, and the hook fails open on every guardrail.
  '_allow-once.mjs',
  // `e2e/install.e2e.mjs` asserts that every shipped hook module is either
  // listed here or imported by nothing that is installed.
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_CAPTURE_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  HOOK_COMPACT_BASENAME,
];

/**
 * The hooks shipped inside this package (`packages/cli/hooks`, published as
 * part of `files`). Resolved from this module's own location so it works the
 * same from `dist/`, from `tsx src/`, and from an `npx` cache.
 */
export function packagedHooksDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
}

export function hookPathsIn(dir: string): HookPaths {
  return {
    contextHookPath: join(dir, HOOK_CONTEXT_BASENAME),
    reportHookPath: join(dir, HOOK_REPORT_BASENAME),
    captureHookPath: join(dir, HOOK_CAPTURE_BASENAME),
    toolContextHookPath: join(dir, HOOK_TOOLCONTEXT_BASENAME),
    compactHookPath: join(dir, HOOK_COMPACT_BASENAME),
  };
}

export interface HookInstallResult {
  readonly dir: string;
  readonly files: readonly string[];
  /**
   * `_`-prefixed modules left by an older install, deleted by this one.
   * Usually empty.
   */
  readonly removed: readonly string[];
  readonly paths: HookPaths;
}

/**
 * The five names a vendor's config executes. In the compiled build these are
 * hardlinks to the binary; the `_`-prefixed modules are bundled inside it and
 * not written to disk.
 */
const HOOK_ENTRY_POINTS: readonly string[] = [
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_CAPTURE_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  HOOK_COMPACT_BASENAME,
];

/**
 * The names the compiled build links. On Windows each entry point also gets its
 * `.exe` twin (see `windowsHookName`); the `.mjs` names stay, because every vendor
 * config names them and `isOurHookCommand` recognises us by them.
 */
export function hookLinkNames(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === 'win32'
    ? [...HOOK_ENTRY_POINTS, ...HOOK_ENTRY_POINTS.map(windowsHookName)]
    : HOOK_ENTRY_POINTS;
}

/** Where a cross-device install parks its own copy of the binary. */
const RUNTIME_COPY = '.harbor-runtime';

/**
 * The version the parked binary copy was built from.
 *
 * Written only on the EXDEV path and read by `hookScriptsAreCurrent`, so a
 * copy from an older version is not reported as current.
 */
const RUNTIME_STAMP = '.harbor-runtime.version';

/**
 * `_`-prefixed modules in the hook directory that this build does not install.
 *
 * Matched by shape (`_` prefix, `.mjs` suffix) rather than by name, because a
 * list of names belongs to this version and these files belong to an older one.
 * Nothing else writes to the directory, so a file of that shape is ours.
 * Sorted, so the result does not depend on readdir order.
 */
async function staleInternals(
  dir: string,
  keep: ReadonlySet<string>
): Promise<readonly string[]> {
  let present: string[];
  try {
    present = await readdir(dir);
  } catch {
    // No directory is not a dirty directory.
    return [];
  }
  return present
    .filter((name) => name.startsWith('_') && name.endsWith('.mjs') && !keep.has(name))
    .sort();
}

/**
 * Delete the stale internal modules. An update must remove them, not only
 * overwrite the entry points, so old source does not stay in `~/.harbor/bin`.
 */
async function sweepStaleInternals(
  dir: string,
  keep: ReadonlySet<string>
): Promise<readonly string[]> {
  const stale = await staleInternals(dir, keep);
  for (const name of stale) await rm(join(dir, name), { force: true });
  return stale;
}

/**
 * Install the hooks as hardlinks to this binary.
 *
 * A hardlink keeps the name the hook was invoked as in `process.execPath`, so
 * `binary-entry.mjs` can read the basename and run that hook. A symlink is
 * resolved and reports its target instead. The installed paths stay the same,
 * so vendor configs need no change. All five names share one inode.
 */
async function installHookLinks(): Promise<HookInstallResult> {
  const dir = hooksBinDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });

  // `link` cannot cross filesystems, and a global npm prefix on a different
  // volume from $HOME is ordinary. The fallback copies the binary ONCE and
  // links the five names to that, rather than five 60 MB copies.
  let source = process.execPath;
  const names = hookLinkNames();
  const linkAll = async (from: string): Promise<void> => {
    for (const file of names) {
      const target = join(dir, file);
      await rm(target, { force: true });
      await link(from, target);
    }
  };

  try {
    await linkAll(source);
    // The links point at the binary itself, so a copy parked by a cross-device
    // install has no referent. Remove it and its stamp.
    await rm(join(dir, RUNTIME_COPY), { force: true });
    await rm(join(dir, RUNTIME_STAMP), { force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    source = join(dir, RUNTIME_COPY);
    await rm(source, { force: true });
    await copyFile(process.execPath, source);
    await chmod(source, 0o700);
    await linkAll(source);
    // The stamp lets `hookScriptsAreCurrent` tell which version the copy is.
    // Without it, links matching an old copy would be reported as current.
    await writeFile(join(dir, RUNTIME_STAMP), `${bakedVersion() ?? ''}\n`, { mode: 0o600 });
  }

  // A hardlink shares the inode, so one chmod covers every name - but the
  // binary must stay executable for the vendor to run it at all.
  await chmod(source, 0o700);

  // The install the links belong to, for the daily job's update command: run as
  // a link, it cannot tell an npm install from anything else. `process.execPath`
  // even on the EXDEV path, because the npm install is what an update replaces.
  await writeFile(hooksLinkedFromFile(), `${process.execPath}\n`, { mode: 0o600 });

  // Nothing this build installs is `_`-prefixed, so everything of that shape is
  // a previous install's source and all of it goes.
  const removed = await sweepStaleInternals(dir, new Set());

  return { dir, files: names, removed, paths: hookPathsIn(dir) };
}

/**
 * Copy the hook scripts to `~/.harbor/bin/` and make the entry points
 * executable. Idempotent, and safe while another process does the same: each
 * file is written to a temp name and renamed, so a hook never reads a
 * truncated file.
 */
export async function installHookScripts(
  sourceDir: string = packagedHooksDir()
): Promise<HookInstallResult> {
  // The compiled binary has no `hooks/` directory to copy from (it would
  // resolve into bun's virtual filesystem), so it installs links to itself.
  if (isCompiledBinary()) {
    const linked = await installHookLinks();
    await settleCliRelease();
    return linked;
  }

  const dir = hooksBinDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const available = new Set(await readdir(sourceDir));
  const missing = HOOK_FILES.filter((f) => !available.has(f));
  if (missing.length > 0) {
    throw new Error(
      `Hook scripts missing from ${sourceDir}: ${missing.join(', ')}. ` +
        `This is a packaging fault, not a configuration one.`
    );
  }

  for (const file of HOOK_FILES) {
    const target = join(dir, file);
    const tmp = `${target}.${process.pid}.tmp`;
    await copyFile(join(sourceDir, file), tmp);
    // Entry points are exec'd by the agent; the two `_`-prefixed modules are
    // only ever imported, so they stay 0600.
    const executable = !file.startsWith('_');
    await chmod(tmp, executable ? 0o700 : 0o600);
    await rename(tmp, target);
  }

  // Remove modules that an older `HOOK_FILES` installed and this one does not.
  const removed = await sweepStaleInternals(dir, new Set(HOOK_FILES));

  // The hooks now run as this version, so settle the release notice
  // (`settleCliRelease`).
  await settleCliRelease();

  return { dir, files: HOOK_FILES, removed, paths: hookPathsIn(dir) };
}

/**
 * Whether the installed scripts match the ones this CLI ships.
 *
 * `doctor` needs this: a machine that installed hooks from an older release has
 * working-but-stale scripts, which is a different problem from "not installed" and deserves a different sentence.
 */
export async function hookScriptsAreCurrent(
  sourceDir: string = packagedHooksDir()
): Promise<boolean> {
  const dir = hooksBinDir();

  // In the compiled build "current" is not a content comparison: the installed
  // entry points are hardlinks, so they are current exactly when they still
  // share an inode with the binary that is running. That also makes an update
  // self-detecting - a new binary is a new inode, so the old links read stale
  // without anyone having to version them.
  if (isCompiledBinary()) {
    try {
      const running = await stat(process.execPath);
      // The copy counts as current only if it was made from this version. A
      // missing stamp reads as not current, which costs one `harbor init`.
      const baked = bakedVersion();
      const stamped = await readFile(join(dir, RUNTIME_STAMP), 'utf8').catch(() => null);
      const copy =
        baked !== undefined && stamped !== null && stamped.trim() === baked
          ? await stat(join(dir, RUNTIME_COPY)).catch(() => null)
          : null;
      for (const file of hookLinkNames()) {
        const installed = await stat(join(dir, file));
        const matchesRunning = installed.ino === running.ino && installed.dev === running.dev;
        const matchesCopy =
          copy !== null && installed.ino === copy.ino && installed.dev === copy.dev;
        if (!matchesRunning && !matchesCopy) return false;
      }
      // The links can be perfect and the directory still wrong. A leftover
      // `_*.mjs` is a pre-binary install that was upgraded without re-running
      // `init`, and `init` is the only thing that sweeps it, so answering
      // "current" here is exactly what would leave our source on that machine
      // forever. Reporting it is what makes the sweep reachable.
      return (await staleInternals(dir, new Set())).length === 0;
    } catch {
      return false;
    }
  }

  for (const file of HOOK_FILES) {
    try {
      const [installed, shipped] = await Promise.all([
        readFile(join(dir, file), 'utf8'),
        readFile(join(sourceDir, file), 'utf8'),
      ]);
      if (installed !== shipped) return false;
    } catch {
      return false;
    }
  }
  // Same rule as the compiled branch above, and for the same reason: the files
  // this build ships can all match while a module an OLDER build installed sits
  // beside them. `init` is the only thing that sweeps it, so a green answer
  // here is what would keep it there.
  return (await staleInternals(dir, new Set(HOOK_FILES))).length === 0;
}
