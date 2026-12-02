#!/usr/bin/env node
/**
 * Compile the CLI to a standalone binary, one per platform.
 *
 * One file per platform, with its own runtime: `harbor` and its hooks start
 * fast and do not depend on which Node a person has installed.
 *
 * ⚠️ This does NOT replace `npm run build`. The `tsc` build still produces
 * `dist` for the test suites that import it.
 *
 * The version is read from `package.json` HERE and injected with `--define`,
 * which is what lets `build-info.ts` prefer a baked value without reintroducing
 * the drift the old runtime read existed to prevent: there is one source.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const outDir = join(root, 'binaries');

/**
 * The six targets. Windows included.
 *
 * `name` is the npm platform package suffix and must match the `os`/`cpu`
 * pair the wrapper resolves, or a user silently gets no binary at all.
 */
const TARGETS = [
  { name: 'darwin-arm64', bunTarget: 'bun-darwin-arm64', os: 'darwin', cpu: 'arm64', ext: '' },
  { name: 'darwin-x64', bunTarget: 'bun-darwin-x64', os: 'darwin', cpu: 'x64', ext: '' },
  { name: 'linux-x64', bunTarget: 'bun-linux-x64', os: 'linux', cpu: 'x64', ext: '' },
  { name: 'linux-arm64', bunTarget: 'bun-linux-arm64', os: 'linux', cpu: 'arm64', ext: '' },
  { name: 'linux-x64-musl', bunTarget: 'bun-linux-x64-musl', os: 'linux', cpu: 'x64', ext: '' },
  { name: 'win32-x64', bunTarget: 'bun-windows-x64', os: 'win32', cpu: 'x64', ext: '.exe' },
];

/**
 * The argv for one target's compile, as a list so the `--define` shape is
 * testable without running bun. Exported for build-binary-args.test.ts.
 *
 * Bun takes `--define KEY=VALUE` as TWO argv entries. esbuild's
 * `--define:KEY=VALUE` form is accepted and then silently ignored: the build
 * succeeds, the identifier stays undefined, and the only symptom is
 * `harbor --version` falling back to a `package.json` the binary does not
 * contain.
 */
export function buildArgs({ bunTarget, version, entry, outfile }) {
  return [
    'build',
    '--compile',
    `--target=${bunTarget}`,
    // 🔴 The hooks are this binary and run inside whatever repo the agent is
    // in. Bun autoloads that folder's `bunfig.toml` (a `preload` runs the
    // repo's code) and `.env` (it can move `HARBOR_HOME`) unless told not to.
    // `check-binary-autoload.mjs` runs the artifact to prove both are off.
    // Tsconfig and package.json autoload are already off by default.
    '--no-compile-autoload-bunfig',
    '--no-compile-autoload-dotenv',
    '--define',
    `__HARBOR_VERSION__=${JSON.stringify(version)}`,
    '--define',
    '__HARBOR_COMPILED__=true',
    '--minify',
    entry,
    '--outfile',
    outfile,
  ];
}

// Everything below is the SCRIPT, not the module. Importing this file (the
// arg test does) must not compile 435 MB of binaries as a side effect, which is
// exactly what it did the first time the test ran.
const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (!invokedDirectly) {
  // Imported for `buildArgs`. Nothing else to do.
} else {

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const targets = only.length > 0 ? TARGETS.filter((t) => only.includes(t.name)) : TARGETS;
if (targets.length === 0) {
  console.error(`No target matched ${only.join(', ')}. Known: ${TARGETS.map((t) => t.name).join(', ')}`);
  process.exit(2);
}

mkdirSync(outDir, { recursive: true });

const results = [];
for (const target of targets) {
  const outfile = join(outDir, `harbor-${target.name}${target.ext}`);
  process.stdout.write(`  ${target.name} … `);
  const started = Date.now();
  execFileSync(
    'bun',
    buildArgs({
      bunTarget: target.bunTarget,
      version: pkg.version,
      entry: join(root, 'src/binary-entry.mjs'),
      outfile,
    }),
    { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] }
  );
  const bytes = statSync(outfile).size;
  results.push({ target: target.name, bytes, outfile });
  process.stdout.write(`${(bytes / 1024 / 1024).toFixed(1)} MB  (${Date.now() - started} ms)\n`);
}

const total = results.reduce((sum, r) => sum + r.bytes, 0);
console.log(`\n${results.length} target(s), ${(total / 1024 / 1024).toFixed(1)} MB total, v${pkg.version}`);

}
