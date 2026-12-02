/**
 * The compiled binary's entry point, and the reason the hooks stop being source.
 *
 * Each hook in `~/.harbor/bin/` (`session-context.mjs` and the rest) is a
 * hardlink to this binary: same inode, so no extra disk. A compiled binary
 * reports the name it was invoked as in `process.execPath` (a symlink is
 * resolved away, a hardlink is not). So the dispatcher below reads the basename and runs that
 * hook, while `isOurHookCommand` still matches on basename and every
 * settings.json stays byte-identical. Nothing to migrate.
 *
 * The hooks are imported STATICALLY and by literal, which is what lets bun
 * bundle them into the binary. An import path built with `join()` is invisible
 * to the bundler and breaks inside the binary.
 */
import { basename } from 'node:path';

// ⚠️ No TOP-LEVEL await anywhere in this file. `bun build --bytecode`
// compiles to a CommonJS-compatible form and rejects it outright, and bytecode
// is what stops the bundled JS from being recoverable with `strings` — the
// difference between a binary that is awkward to read and one that has no
// source text in it at all.
const HOOKS = new Set([
  'session-context.mjs',
  'session-report.mjs',
  'session-capture.mjs',
  'session-compact.mjs',
  'session-toolcontext.mjs',
]);

// A Windows twin (`session-context.exe`, see `windowsHookName` in providers/claude.ts)
// is the same hook under the name PowerShell will execute.
const invokedAs = basename(process.execPath).replace(/\.exe$/i, '.mjs');

// The prompt hook starts the daily job by re-running this binary, still under the hook's
// name, with this argument (`hooks/_daily.mjs`). Checked BEFORE the name, which would
// otherwise run the hook again. No host passes arguments to a hook, so only that spawn
// can set it.
const DAILY_FLAG = '--harbor-daily';

function dispatch() {
  if (process.argv.includes(DAILY_FLAG)) return import('./daily-entry.ts');
  switch (invokedAs) {
    case 'session-context.mjs':
      return import('./hooks/session-context.mjs');
    case 'session-report.mjs':
      return import('./hooks/session-report.mjs');
    case 'session-capture.mjs':
      return import('./hooks/session-capture.mjs');
    case 'session-compact.mjs':
      return import('./hooks/session-compact.mjs');
    case 'session-toolcontext.mjs':
      return import('./hooks/session-toolcontext.mjs');
    default:
      return import('./index.ts');
  }
}

dispatch().catch((err) => {
  // 🚨 The two callers have OPPOSITE contracts, and this is the only place that
  // knows which one is running. A hook must exit 0 whatever happens — the agent
  // reads a non-zero hook as a failed turn, so a crash here would surface to the
  // user as their prompt breaking. The CLI must NOT exit 0 on a failure, because
  // exit 0 with no output is the precise signature of the dead-binary bug this
  // build already shipped once.
  if (HOOKS.has(invokedAs)) process.exit(0);
  process.stderr.write(`harbor: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
