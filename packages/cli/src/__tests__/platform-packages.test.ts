// Which CLI binary each machine installs and runs: the platform packages'
// `os`/`cpu` (what npm installs on), and the wrapper's pick (bin/harbor.mjs).
// Windows on Arm has no Arm build, so it installs and runs the x64 one, which
// Windows runs on Arm.

import { describe, expect, it } from 'vitest';

// @ts-expect-error the build script is plain ESM with no types
import { TARGETS, platformManifest } from '../../scripts/build-packages.mjs';
// @ts-expect-error the wrapper is plain ESM with no types
import { platformPackage } from '../../bin/harbor.mjs';

interface Target {
  readonly name: string;
  readonly os: string;
  readonly cpu: string;
}
interface Manifest {
  readonly os: readonly string[];
  readonly cpu: readonly string[];
}

const manifest = (name: string): Manifest => {
  const target = (TARGETS as readonly Target[]).find((t) => t.name === name);
  if (target === undefined) throw new Error(`no target ${name}`);
  return (platformManifest as (t: Target, v: string) => Manifest)(target, '1.2.3');
};
const pick = platformPackage as (platform: string, arch: string, musl: boolean, name: string) => string | null;

describe('the CLI binary on each machine', () => {
  it('lets npm install the Windows x64 binary on Windows on Arm too', () => {
    expect(manifest('win32-x64')).toMatchObject({ os: ['win32'], cpu: ['x64', 'arm64'] });
  });

  it('keeps every other package to its own cpu', () => {
    expect(manifest('darwin-arm64').cpu).toEqual(['arm64']);
    expect(manifest('linux-x64').cpu).toEqual(['x64']);
    expect(manifest('linux-arm64').cpu).toEqual(['arm64']);
  });

  it('runs the x64 binary on Windows on Arm, and the native one everywhere else', () => {
    expect(pick('win32', 'arm64', false, 'harborloop')).toBe('@gethrbr/harborloop-win32-x64');
    expect(pick('win32', 'x64', false, 'harborloop')).toBe('@gethrbr/harborloop-win32-x64');
    expect(pick('darwin', 'arm64', false, 'harborloop')).toBe('@gethrbr/harborloop-darwin-arm64');
    expect(pick('linux', 'x64', true, 'harborloop')).toBe('@gethrbr/harborloop-linux-x64-musl');
    expect(pick('win32', 'ia32', false, 'harborloop')).toBeNull();
  });
});
