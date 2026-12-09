#!/usr/bin/env node
/**
 * The published `harbor` command: find this machine's binary, prove it is ours,
 * and run it.
 *
 * The binary is 60-86 MB per platform, so each platform is its own optional
 * dependency with `os`/`cpu` fields, and npm installs only the matching one.
 * This shim is the only JavaScript that ships. The hooks do not come through
 * here: `harbor init` hardlinks them to the binary, so a prompt pays nothing.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/**
 * musl and glibc need different binaries and both report `linux`/`x64`.
 *
 * `process.report` names the glibc it is running against; on Alpine there is no
 * glibc and the field is absent. Getting this wrong is not a graceful
 * degradation, it is a binary that dies with a linker error most users cannot
 * read, so the check is explicit rather than inferred from a distro name.
 */
export function isMusl(platform = process.platform, report = () => process.report?.getReport()) {
  if (platform !== 'linux') return false;
  try {
    const r = report();
    const header = typeof r === 'object' && r !== null ? r.header : null;
    return !(header && typeof header.glibcVersionRuntime === 'string');
  } catch {
    return false;
  }
}

/**
 * The wrapper's own npm name, read from the package.json it ships in, so the
 * platform packages it looks for are `@gethrbr/<name>-<target>` for whichever
 * name this release went out under.
 */
export const PACKAGE = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')
).name;

export function platformPackage(platform = process.platform, arch = process.arch, musl = isMusl(platform), name = PACKAGE) {
  const scoped = (target) => `@gethrbr/${name}-${target}`;
  if (platform === 'darwin' && arch === 'arm64') return scoped('darwin-arm64');
  if (platform === 'darwin' && arch === 'x64') return scoped('darwin-x64');
  if (platform === 'linux' && arch === 'arm64') return scoped('linux-arm64');
  if (platform === 'linux' && arch === 'x64') return scoped(musl ? 'linux-x64-musl' : 'linux-x64');
  // Windows on Arm runs the x64 binary (no Arm build for Windows; Windows runs x64 on Arm).
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) return scoped('win32-x64');
  return null;
}

/**
 * Hash a file in 1 MB chunks rather than reading it whole.
 *
 * 62-86 MB through `readFileSync` is 86 MB of resident memory a moment before
 * we spawn a second process that needs its own. Chunked is the same 40 ms and a
 * bounded footprint.
 */
export function sha256File(path) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    let read;
    while ((read = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Does the binary on disk match the one this release published?
 *
 * This shim runs an executable from a separate npm package with the user's full
 * privileges, and that program edits agent configs and installs hooks. So a
 * tampered platform package, registry mirror or `node_modules` must not run.
 * `checksums.json` is built from the exact bytes packed into each platform
 * package and ships inside this wrapper. It fails closed, including when the
 * manifest or this platform's entry is missing: `release.mjs` refuses to publish
 * without one, so absence means the binary is not ours.
 */
export function verifyIntegrity(binary, manifestPath, pkg) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return { ok: false, reason: `integrity manifest is missing or unreadable at ${manifestPath}` };
  }
  if (manifest.algorithm !== 'sha256') {
    return { ok: false, reason: `integrity manifest uses unknown algorithm ${String(manifest.algorithm)}` };
  }
  const expected = manifest.binaries?.[pkg];
  if (typeof expected !== 'string' || expected.length !== 64) {
    return { ok: false, reason: `integrity manifest has no sha256 for ${pkg}` };
  }
  let actual;
  try {
    actual = sha256File(binary);
  } catch (err) {
    return { ok: false, reason: `could not read ${binary}: ${err.message}` };
  }
  if (actual !== expected) {
    return { ok: false, reason: `${binary}\n  expected sha256 ${expected}\n  found    sha256 ${actual}` };
  }
  return { ok: true };
}

function main(argv = process.argv.slice(2)) {
  const pkg = platformPackage();
  if (pkg === null) {
    process.stderr.write(
      `harbor: no build for ${process.platform}/${process.arch}.\n` +
        `Supported: macOS (arm64, x64), Linux (x64, arm64, x64-musl), Windows (x64).\n`
    );
    return 1;
  }

  let binary;
  try {
    binary = require.resolve(`${pkg}/bin/harbor${process.platform === 'win32' ? '.exe' : ''}`);
  } catch {
    // An optional dependency that failed to install is SILENT by design, so this
    // is the only place a user ever learns it happened. Naming the package is the
    // difference between an actionable message and a mystery.
    process.stderr.write(
      `harbor: the binary for ${process.platform}/${process.arch} is not installed.\n` +
        `It ships as the optional dependency ${pkg}.\n` +
        `Reinstall with:  npm install ${pkg}\n` +
        `If you installed with --no-optional, that flag is why.\n`
    );
    return 1;
  }

  // The escape hatch exists so a mismatch is a support ticket rather than an
  // unusable install, and it is loud on every run so it cannot become the
  // permanent state of someone's machine without them knowing.
  if (process.env.HARBOR_SKIP_INTEGRITY === '1') {
    process.stderr.write('harbor: HARBOR_SKIP_INTEGRITY=1: running an UNVERIFIED binary.\n');
  } else {
    const manifest = join(dirname(fileURLToPath(import.meta.url)), 'checksums.json');
    const verdict = verifyIntegrity(binary, manifest, pkg);
    if (!verdict.ok) {
      process.stderr.write(
        `harbor: refusing to run: the binary does not match this release.\n` +
          `  ${verdict.reason}\n` +
          `Reinstall with:  npm install --force ${PACKAGE}\n` +
          `If you build harbor yourself, run the binary directly instead of through this shim.\n`
      );
      return 1;
    }
  }

  // `stdio: 'inherit'` so the child owns the real terminal: `harbor login` opens a
  // browser and prints a URL, and `doctor` renders a table. Neither survives being
  // piped through a parent that buffers.
  const result = spawnSync(binary, argv, { stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`harbor: could not run ${binary}: ${result.error.message}\n`);
    return 1;
  }
  // A signalled child has a null status. Report it the way a shell would, so a
  // Ctrl-C is not reported as a clean exit.
  return result.status === null ? 1 : result.status;
}

// npm links this file into `node_modules/.bin` as a SYMLINK, so `argv[1]` is the
// link and `import.meta.url` is the target. `realpath` is what makes them equal.
// A shim that cannot tell must still run: refusing would brick the command.
let isEntry = true;
try {
  isEntry =
    process.argv[1] === undefined || realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
} catch {
  isEntry = true;
}
if (isEntry) process.exit(main());
