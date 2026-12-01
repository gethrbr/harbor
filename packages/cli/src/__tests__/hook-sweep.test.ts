import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type InstallModule = typeof import('../install-hooks.js');

let home: string;
let install: InstallModule;
let binDir: string;

/** Recognisable bytes, so "was it replaced" and "was it removed" are different. */
const STALE = '// left behind by an older harbor install\n';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-hooksweep-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  install = await import('../install-hooks.js');
  binDir = join(home, 'bin');
  await mkdir(binDir, { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('an install cleans up after the install before it', () => {
  it('removes a module no current build installs', async () => {
    // `_retired.mjs` is in no `HOOK_FILES`, past or present, which is exactly
    // the case a copy-the-current-list installer cannot reach: it never writes
    // that name, so it never touches the file.
    await writeFile(join(binDir, '_retired.mjs'), STALE);

    const result = await install.installHookScripts();

    expect(await readdir(binDir)).not.toContain('_retired.mjs');
    expect(result.removed).toEqual(['_retired.mjs']);
  });

  it('replaces, rather than deletes, a module this build still ships', async () => {
    // The distinction that makes the sweep safe. `_shared.mjs` is live in the
    // source build, so a sweep that matched on the `_` prefix alone would
    // delete the module every installed hook imports at module scope, and every
    // prompt on that machine would die in the module loader before its first
    // try/catch.
    await writeFile(join(binDir, '_shared.mjs'), STALE);

    const result = await install.installHookScripts();

    const shipped = await readFile(join(install.packagedHooksDir(), '_shared.mjs'), 'utf8');
    expect(await readFile(join(binDir, '_shared.mjs'), 'utf8')).toBe(shipped);
    expect(result.removed).not.toContain('_shared.mjs');
  });

  it('leaves files that are not ours alone', async () => {
    // The directory is created 0700 by us and nothing else writes there, which
    // is the argument for sweeping by shape at all. It is still worth pinning
    // that the shape is BOTH halves: a `_`-prefixed file that is not a module,
    // and a `.mjs` that is not `_`-prefixed, are both out of scope.
    await writeFile(join(binDir, '_notes.txt'), STALE);
    await writeFile(join(binDir, '.harbor-runtime'), STALE);

    const result = await install.installHookScripts();

    const present = await readdir(binDir);
    expect(present).toContain('_notes.txt');
    expect(present).toContain('.harbor-runtime');
    expect(result.removed).toEqual([]);
  });

  it('reports nothing to sweep on a genuinely clean machine', async () => {
    const result = await install.installHookScripts();
    expect(result.removed).toEqual([]);
    // And the install itself still happened, so an empty `removed` is not being
    // read off a run that did nothing.
    expect(await readdir(binDir)).toEqual(expect.arrayContaining([...install.HOOK_FILES]));
  });

  it('sweeps every stale module in one pass, sorted', async () => {
    // Eight is the real number a 0.3.0 machine carries. Sorted so a caller that
    // prints the set does not print it in readdir order.
    await writeFile(join(binDir, '_zulu.mjs'), STALE);
    await writeFile(join(binDir, '_alpha.mjs'), STALE);
    await writeFile(join(binDir, '_mike.mjs'), STALE);

    const result = await install.installHookScripts();

    const present = await readdir(binDir);
    for (const name of ['_alpha.mjs', '_mike.mjs', '_zulu.mjs']) {
      expect(present).not.toContain(name);
    }
    expect(result.removed).toEqual(['_alpha.mjs', '_mike.mjs', '_zulu.mjs']);
  });
});

describe('hookScriptsAreCurrent, in the build vitest can run', () => {
  it('is false when a module this build ships is missing', async () => {
    await install.installHookScripts();
    await rm(join(binDir, '_shared.mjs'));
    expect(await install.hookScriptsAreCurrent()).toBe(false);
  });

  it('is false when a module from an older build is still on disk', async () => {
    await install.installHookScripts();
    await writeFile(join(binDir, '_retired.mjs'), STALE);
    expect(await install.hookScriptsAreCurrent()).toBe(false);
  });

  it('is true right after an install that had to sweep', async () => {
    await writeFile(join(binDir, '_retired.mjs'), STALE);
    await install.installHookScripts();
    // The other half: sweeping is part of converging, not a separate step
    // someone has to remember. If the sweep left the directory in a state the
    // check above calls stale, `doctor` would send the user back to `init`
    // forever.
    expect(await install.hookScriptsAreCurrent()).toBe(true);
  });
});

describe('an install ends the update notice', () => {
  it('marks a verdict naming this version current', async () => {
    // `harbor update` ends by running the new binary's `init`, which installs
    // the hooks. The notice prints on every prompt while the verdict says behind,
    // and the old binary wrote it.
    const current = await (await import('../machine.js')).readCliVersion();
    await writeFile(
      join(home, 'cli-release.json'),
      JSON.stringify({
        latest: current,
        current: '0.1.0',
        behind: true,
        command: 'harbor update',
        checkedAt: '',
      })
    );

    await install.installHookScripts();

    const stored = JSON.parse(await readFile(join(home, 'cli-release.json'), 'utf8'));
    expect(stored).toMatchObject({ latest: current, current, behind: false });
  });
});
