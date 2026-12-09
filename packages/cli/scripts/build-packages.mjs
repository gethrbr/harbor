#!/usr/bin/env node
/**
 * Assemble the seven packages a release publishes.
 *
 * Six platform packages, each carrying one
 * binary and the `os`/`cpu` fields npm resolves on, plus the `harborloop`
 * wrapper that declares them as optional dependencies and ships nothing but the
 * shim.
 *
 * 🔑 **The wrapper's `files` is the whole point of the exercise.** The repo's
 * package.json ships `dist` and `hooks` for the workspace symlink
 * `node_modules/harborloop -> ../packages/cli`. Nothing resolves the PUBLISHED
 * tarball to get them. So the published wrapper drops
 * `dist`, `hooks`, `main` and `types`: they serve the workspace, not the
 * tarball.
 *
 * ⚠️ Publish order is NOT arbitrary: the platform packages must exist on the
 * registry BEFORE the wrapper that depends on them, or the first install of the
 * wrapper resolves nothing and the optional dependency fails silently.
 */
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const outDir = join(root, 'dist-packages');
const SCOPE = '@gethrbr';

/** The wrapper's npm name; each platform package is `@gethrbr/<name>-<target>`. */
export const PACKAGE = pkg.name;

export const TARGETS = [
  { name: 'darwin-arm64', os: 'darwin', cpu: 'arm64', ext: '' },
  { name: 'darwin-x64', os: 'darwin', cpu: 'x64', ext: '' },
  { name: 'linux-x64', os: 'linux', cpu: 'x64', ext: '' },
  { name: 'linux-arm64', os: 'linux', cpu: 'arm64', ext: '' },
  { name: 'linux-x64-musl', os: 'linux', cpu: 'x64', ext: '', libc: 'musl' },
  // `runsOn`: Windows on Arm installs the x64 binary too (Windows runs x64
  // programs on Arm), since there is no Arm build for Windows. Without it npm
  // skips the package on an Arm machine and harbor has no binary there.
  { name: 'win32-x64', os: 'win32', cpu: 'x64', ext: '.exe', runsOn: ['x64', 'arm64'] },
];

/** The platform package's package.json. Exported so a test can assert its shape. */
export function platformManifest(target, version) {
  return {
    name: `${SCOPE}/${PACKAGE}-${target.name}`,
    version,
    description: `The harbor CLI binary for ${target.os} ${target.cpu}${target.libc ? ` (${target.libc})` : ''}.`,
    license: pkg.license,
    homepage: pkg.homepage,
    // npm provenance rejects a publish whose repository does not match the repo
    // that built it.
    repository: pkg.repository,
    // What npm resolves on. Without these the wrong binary installs everywhere.
    os: [target.os],
    cpu: target.runsOn ?? [target.cpu],
    ...(target.libc ? { libc: [target.libc] } : {}),
    files: ['bin'],
    // A scoped package defaults to RESTRICTED, and a restricted optional
    // dependency fails to install for everyone who is not us — silently,
    // because that is what optional means.
    publishConfig: { access: 'public' },
  };
}

/**
 * Hash in 1 MB chunks. Six binaries at 62-86 MB is 435 MB; reading them whole
 * is 435 MB of peak RSS in a release step for no reason.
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
 * 🔒 The integrity manifest the wrapper checks before it executes anything.
 *
 * Digests are taken from the bytes ALREADY COPIED into each platform package,
 * not from `binaries/`, so what is hashed is what npm packs. This file ships
 * inside the wrapper, so the digests and the shim that enforces them are one
 * publish and cannot be separated by an attacker who holds only a platform
 * package. `bin/harbor.mjs` fails closed when it is missing.
 */
export function checksumManifest(entries, version) {
  const binaries = {};
  for (const { name, digest } of entries) binaries[name] = digest;
  return { version, algorithm: 'sha256', binaries };
}

/** The wrapper's published package.json, derived from the repo's. */
export function wrapperManifest(source, version) {
  const optional = {};
  for (const target of TARGETS) optional[`${SCOPE}/${PACKAGE}-${target.name}`] = version;
  return {
    name: source.name,
    version,
    description: source.description,
    type: 'module',
    license: source.license,
    homepage: source.homepage,
    repository: source.repository,
    bin: { harbor: 'bin/harbor.mjs' },
    // No `main`, no `types`, no `dist`, no `hooks`. See the header.
    files: ['bin', 'LICENSE', 'README.md'],
    engines: source.engines,
    keywords: source.keywords,
    optionalDependencies: optional,
    publishConfig: source.publishConfig,
  };
}

const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const built = [];
  for (const target of TARGETS) {
    const binary = join(root, 'binaries', `harbor-${target.name}${target.ext}`);
    try {
      statSync(binary);
    } catch {
      console.error(`Missing ${binary}. Run \`node scripts/build-binary.mjs\` first.`);
      process.exit(1);
    }
    const dir = join(outDir, `${PACKAGE}-${target.name}`);
    mkdirSync(join(dir, 'bin'), { recursive: true });
    const packed = join(dir, 'bin', `harbor${target.ext}`);
    copyFileSync(binary, packed);
    // `copyFileSync` preserves the source mode, and bun emitted darwin-arm64 as
    // 0700 while the other five came out 0755. npm packs whatever it finds, so
    // that one target would install as an executable only the installing user
    // could run. Set it rather than inherit it.
    chmodSync(packed, 0o755);
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify(platformManifest(target, pkg.version), null, 2)}\n`
    );
    copyFileSync(join(root, 'LICENSE'), join(dir, 'LICENSE'));
    built.push({ name: `${SCOPE}/${PACKAGE}-${target.name}`, dir, digest: sha256File(packed) });
  }

  const wrapperDir = join(outDir, PACKAGE);
  mkdirSync(join(wrapperDir, 'bin'), { recursive: true });
  copyFileSync(join(root, 'bin/harbor.mjs'), join(wrapperDir, 'bin/harbor.mjs'));
  writeFileSync(
    join(wrapperDir, 'bin/checksums.json'),
    `${JSON.stringify(checksumManifest(built, pkg.version), null, 2)}\n`
  );
  copyFileSync(join(root, 'LICENSE'), join(wrapperDir, 'LICENSE'));
  copyFileSync(join(root, 'README.md'), join(wrapperDir, 'README.md'));
  writeFileSync(
    join(wrapperDir, 'package.json'),
    `${JSON.stringify(wrapperManifest(pkg, pkg.version), null, 2)}\n`
  );

  console.log(`\nv${pkg.version} — ${built.length} platform packages + wrapper in dist-packages/`);
  for (const b of built) console.log(`  ${b.digest.slice(0, 16)}…  ${b.name}`);
  console.log('Publish the platform packages FIRST, then the wrapper.');
}
