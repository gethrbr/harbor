#!/usr/bin/env node
/**
 * Refuse to publish a release that is not the release we think it is.
 *
 * 🔒 Everything here is a property somebody would otherwise have to REMEMBER,
 * on the one day a year they cut a release. The binary work has three security
 * properties and every one of them is invisible in a green test run:
 *
 *   1. The wrapper ships no source. That is the whole point of compiling, and it
 *      is one `files` entry away from silently reverting.
 *   2. The digests in `checksums.json` are the digests of the binaries actually
 *      packed. A stale manifest does not fail loudly — it bricks every install
 *      with "does not match this release".
 *   3. The wrapper pins its platform packages EXACTLY. A `^` here would let a
 *      later 0.4.x of a platform package be resolved by an 0.4.0 wrapper whose
 *      digests cannot possibly match it.
 *
 * Run against `dist-packages/` after `build-packages.mjs`. Exits non-zero with a
 * named failure, never a generic one.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PACKAGE, TARGETS, sha256File } from './build-packages.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = '@gethrbr';

/** Exactly what the wrapper tarball may contain. Anything else is a leak. */
export const WRAPPER_ALLOWED = new Set([
  'package.json',
  'bin/harbor.mjs',
  'bin/checksums.json',
  'LICENSE',
  'README.md',
]);

/** Exactly what a platform tarball may contain. */
export function platformAllowed(ext) {
  return new Set(['package.json', 'LICENSE', `bin/harbor${ext}`]);
}

/** `npm pack --dry-run` lists what would ship without writing a tarball. */
export function packedFiles(dir) {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: dir, encoding: 'utf8' });
  return JSON.parse(out)[0].files.map((f) => f.path);
}

/**
 * A source file is anything a person could read and learn our implementation
 * from. The wrapper is allowed exactly one `.mjs` and it is on the allowlist, so
 * this is a second, independent net under the allowlist rather than a
 * replacement for it: two different mistakes would have to line up.
 */
export function looksLikeSource(path) {
  if (WRAPPER_ALLOWED.has(path)) return false;
  return /\.(ts|tsx|mts|cts|js|mjs|cjs|map)$/.test(path) || path.startsWith('dist/') || path.startsWith('hooks/');
}

/**
 * Everything below is the SCRIPT, not the module.
 *
 * Without this guard, importing this file would run the verification (minutes
 * of `npm pack`) as a side effect of a test asking what `looksLikeSource` does.
 */
export function main() {
  const failures = [];
  const fail = (msg) => failures.push(msg);
  const ok = (msg) => console.log(`  ✓ ${msg}`);

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const outDir = join(root, 'dist-packages');

  console.log(`Verifying dist-packages/ for v${version}\n`);

  // ── 1. every package was assembled ───────────────────────────────────────────
  for (const t of TARGETS) {
    try {
      statSync(join(outDir, `${PACKAGE}-${t.name}`, 'package.json'));
    } catch {
      fail(`platform package ${PACKAGE}-${t.name} is missing: run build-packages.mjs`);
    }
  }
  try {
    statSync(join(outDir, PACKAGE, 'package.json'));
  } catch {
    fail('wrapper package is missing — run build-packages.mjs');
  }
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  ok(`${TARGETS.length} platform packages + wrapper present`);

  // ── 2. the integrity manifest is complete and CURRENT ────────────────────────
  const manifestPath = join(outDir, PACKAGE, 'bin', 'checksums.json');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    console.error(`  ✗ checksums.json unreadable: ${err.message}`);
    process.exit(1);
  }
  if (manifest.algorithm !== 'sha256') fail(`checksums.json algorithm is ${manifest.algorithm}, expected sha256`);
  if (manifest.version !== version) fail(`checksums.json says v${manifest.version}, package.json says v${version}`);

  for (const t of TARGETS) {
    const name = `${SCOPE}/${PACKAGE}-${t.name}`;
    const claimed = manifest.binaries?.[name];
    if (typeof claimed !== 'string') {
      fail(`checksums.json has no entry for ${name} — the wrapper would fail closed on that platform`);
      continue;
    }
    // Recompute. A manifest that merely EXISTS proves nothing; the failure mode
    // this catches is a manifest written before the last rebuild of a binary.
    const actual = sha256File(join(outDir, `${PACKAGE}-${t.name}`, 'bin', `harbor${t.ext}`));
    if (actual !== claimed) fail(`${name}: manifest says ${claimed.slice(0, 12)}…, packed binary is ${actual.slice(0, 12)}…`);
  }
  const extra = Object.keys(manifest.binaries ?? {}).filter(
    (n) => !TARGETS.some((t) => `${SCOPE}/${PACKAGE}-${t.name}` === n)
  );
  if (extra.length > 0) fail(`checksums.json names packages that are not built: ${extra.join(', ')}`);
  if (failures.length === 0) ok(`checksums.json covers all ${TARGETS.length} binaries and every digest recomputes`);

  // ── 3. the wrapper ships no source ───────────────────────────────────────────
  const wrapperFiles = packedFiles(join(outDir, PACKAGE));
  for (const f of wrapperFiles) {
    if (!WRAPPER_ALLOWED.has(f)) fail(`wrapper tarball contains an unexpected file: ${f}`);
    if (looksLikeSource(f)) fail(`wrapper tarball contains SOURCE: ${f}`);
  }
  for (const required of ['package.json', 'bin/harbor.mjs', 'bin/checksums.json']) {
    if (!wrapperFiles.includes(required)) fail(`wrapper tarball is missing ${required}`);
  }
  ok(`wrapper ships ${wrapperFiles.length} files, none of them source`);

  // ── 4. platform tarballs carry a binary and nothing else ─────────────────────
  for (const t of TARGETS) {
    const allowed = platformAllowed(t.ext);
    for (const f of packedFiles(join(outDir, `${PACKAGE}-${t.name}`))) {
      if (!allowed.has(f)) fail(`${PACKAGE}-${t.name} tarball contains an unexpected file: ${f}`);
    }
  }
  ok('platform tarballs contain a binary, a manifest and a licence');

  // ── 5. the wrapper pins its platform packages EXACTLY ────────────────────────
  const wrapper = JSON.parse(readFileSync(join(outDir, PACKAGE, 'package.json'), 'utf8'));
  const optional = wrapper.optionalDependencies ?? {};
  for (const t of TARGETS) {
    const name = `${SCOPE}/${PACKAGE}-${t.name}`;
    const range = optional[name];
    if (range === undefined) fail(`wrapper does not depend on ${name}`);
    else if (range !== version) fail(`wrapper depends on ${name}@${range}, not the exact ${version}`);
  }
  if (Object.keys(optional).length !== TARGETS.length) {
    fail(`wrapper has ${Object.keys(optional).length} optional dependencies, expected ${TARGETS.length}`);
  }
  for (const forbidden of ['main', 'types', 'scripts', 'dependencies', 'devDependencies']) {
    if (wrapper[forbidden] !== undefined) fail(`wrapper manifest still declares "${forbidden}"`);
  }
  if (wrapper.version !== version) fail(`wrapper manifest is v${wrapper.version}, package.json is v${version}`);
  ok(`wrapper pins all ${TARGETS.length} platform packages at exactly ${version}`);

  if (failures.length > 0) {
    console.error(`\n${failures.length} problem(s):`);
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  console.log(`\nRelease v${version} verified.`);

}

const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
