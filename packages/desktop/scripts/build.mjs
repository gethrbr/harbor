// Bundles the main process and the preload into dist/ as CommonJS.
//
// Bundled, so the app ships no node_modules: `diff` and the CLI modules the
// main process reuses (paths, endpoints, the saved sign-in, the "Report a
// problem" link) are inlined. The preload must be one file: a sandboxed preload
// can require only `electron`.

import { chmodSync, existsSync, readFileSync } from 'node:fs';

import { build } from 'esbuild';

// The CLI modules read their version from a `package.json` beside them, which a
// bundle does not have. Bake this app's version in, as the CLI's compiled build
// does, so "Report a problem" names the Harbor version.
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const shared = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // node-pty is native (a .node file and a spawn-helper program): it ships as a
  // real dependency, unpacked from the asar (electron-builder.yml), not bundled.
  external: ['electron', 'node-pty'],
  define: { __HARBOR_VERSION__: JSON.stringify(version) },
  logLevel: 'warning',
};

await build({ ...shared, entryPoints: ['src/main.ts'], outfile: 'dist/main.cjs' });
await build({ ...shared, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs' });

// node-pty's npm package ships its macOS and Linux spawn-helper without the
// executable bit; electron-builder packs the mode it finds, and a terminal could
// not start without it.
for (const dir of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
  const helper = new URL(`../node_modules/node-pty/prebuilds/${dir}/spawn-helper`, import.meta.url);
  if (existsSync(helper)) chmodSync(helper, 0o755);
}
const built = new URL('../node_modules/node-pty/build/Release/spawn-helper', import.meta.url);
if (existsSync(built)) chmodSync(built, 0o755);

// Dictation's helper (native/dictation): Swift, so it is built only on a Mac
// with Xcode's swiftc, as one universal binary for both Mac builds, into
// native/dictation/build/ (ignored), which electron-builder.yml copies into
// the app's Resources. With no helper the app shows no mic button and nothing
// else changes. On CI it is built only with HARBOR_DICTATION=1, so a release
// carries it only once the release workflow asks for it (and signs it).
/** The Mac CPUs the helper runs on, as swiftc names them. */
const DICTATION_CPUS = ['arm64', 'x86_64'];

await buildDictation();

async function buildDictation() {
  if (process.platform !== 'darwin') return;
  if (process.env.CI && process.env.HARBOR_DICTATION !== '1') return;
  const { execFileSync } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  const folder = fileURLToPath(new URL('../native/dictation/', import.meta.url));
  const swift = join(folder, 'HarborDictation.swift');
  const info = join(folder, 'Info.plist');
  const out = join(folder, 'build');
  const binary = join(out, 'harbor-dictation');
  const stamp = join(out, 'inputs.sha256');

  const run = (args) => execFileSync('xcrun', args, { stdio: ['ignore', 'ignore', 'inherit'] });
  try {
    run(['--find', 'swiftc']);
  } catch {
    console.warn('build: no swiftc (Xcode), so this build has no dictation.');
    return;
  }

  // Rebuilt when the sources or the flags change, judged by their content.
  const flags = ['-O', '-swift-version', '5', '-parse-as-library'];
  const hash = createHash('sha256')
    .update(readFileSync(swift))
    .update(readFileSync(info))
    .update(JSON.stringify({ flags, cpus: DICTATION_CPUS }))
    .digest('hex');
  if (existsSync(binary) && existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) return;

  const work = mkdtempSync(join(tmpdir(), 'harbor-dictation-'));
  try {
    const slices = DICTATION_CPUS.map((cpu) => {
      const slice = join(work, cpu);
      // The Info.plist goes into the binary, where the Speech framework reads it.
      run(['swiftc', ...flags, '-target', `${cpu}-apple-macos12.0`, '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', info, swift, '-o', slice]);
      return slice;
    });
    mkdirSync(out, { recursive: true });
    rmSync(binary, { force: true });
    run(['lipo', '-create', ...slices, '-output', binary]);
    writeFileSync(stamp, hash);
  } catch {
    rmSync(binary, { force: true });
    console.warn('build: the dictation helper did not build, so this build has no dictation.');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
