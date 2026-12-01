import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - untyped `.mjs`, deliberate: this exercises the FILE the
// agent executes, not a re-typed copy of it.
import { renderUpgradeNotice, upgradeNotice } from '../../hooks/_upgrade.mjs';

const render = (release: unknown): string | null =>
  renderUpgradeNotice(release) as string | null;
const notice = (dir: string): string | null => upgradeNotice(dir) as string | null;

const BEHIND = {
  latest: '0.2.1',
  current: '0.1.2',
  behind: true,
  command: 'npx harborloop@latest init',
  checkedAt: '2026-08-28T10:00:00.000Z',
};

let home: string;

async function writeRelease(body: unknown): Promise<void> {
  await writeFile(
    join(home, 'cli-release.json'),
    typeof body === 'string' ? body : JSON.stringify(body)
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-notice-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('renderUpgradeNotice', () => {
  let noColor: string | undefined;
  beforeEach(() => {
    noColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
  });
  afterEach(() => {
    if (noColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = noColor;
  });

  it('names the version and the command, in the shape agents already use', () => {
    expect(render(BEHIND)).toBe(
      '\u001b[33m⚓ harbor 0.2.1 is available. Run: \u001b[1mnpx harborloop@latest init\u001b[0m'
    );
  });

  it('is plain when NO_COLOR is set', () => {
    process.env.NO_COLOR = '1';
    expect(render(BEHIND)).toBe('⚓ harbor 0.2.1 is available. Run: npx harborloop@latest init');
  });

  it('carries the command from the FILE rather than composing one', () => {
    // The daemon owns the update instruction. If it ever has to change (a
    // different install path, a scoped package), it changes in one place and
    // every already-installed hook says the new thing.
    expect(render({ ...BEHIND, command: 'pnpm add -g harborloop@latest' })).toContain(
      'pnpm add -g harborloop@latest'
    );
  });

  describe('says nothing rather than something wrong', () => {
    it.each([
      ['up to date', { ...BEHIND, behind: false }],
      ['behind missing entirely', { latest: '0.2.1', command: 'x' }],
      ['behind as a truthy string', { ...BEHIND, behind: 'yes' }],
      ['no version to name', { ...BEHIND, latest: '' }],
      ['no command to give', { ...BEHIND, command: '   ' }],
      ['null', null],
      ['not an object', '0.2.1'],
    ])('%s', (_label, input) => {
      expect(render(input)).toBeNull();
    });
  });
});

/** The file the hook stamped up to 0.6.10, under the name it had on disk. */
const OLD_STAMP = 'upgrade-notified-at';

describe('upgradeNotice', () => {
  it('prints on every prompt while the machine is behind', async () => {
    await writeRelease(BEHIND);

    expect(notice(home)).toContain('0.2.1');
    expect(notice(home)).toContain('0.2.1');
    expect(notice(home)).toContain('0.2.1');
  });

  it('stops once the verdict says current', async () => {
    await writeRelease(BEHIND);
    expect(notice(home)).toContain('0.2.1');
    await writeRelease({ ...BEHIND, current: '0.2.1', behind: false });
    expect(notice(home)).toBeNull();
  });

  it('is not silenced by a leftover stamp from 0.6.10', async () => {
    // Up to 0.6.10 the hook printed once a day and stamped `OLD_STAMP`.
    // A machine updating from one of those still has today's stamp.
    await writeRelease(BEHIND);
    await writeFile(join(home, OLD_STAMP), `${new Date().toISOString()}\n`);
    expect(notice(home)).toContain('0.2.1');
  });

  it('writes nothing', async () => {
    await writeRelease(BEHIND);
    notice(home);
    await expect(readFile(join(home, OLD_STAMP), 'utf8')).rejects.toThrow();
  });

  it('is silent when no daemon has ever written a verdict', () => {
    // The common case on a fresh machine. Absent is not an error.
    expect(notice(home)).toBeNull();
  });

  it('is silent on a file caught mid-write', async () => {
    await writeRelease('{"latest":"0.2.1","behind":tr');
    expect(notice(home)).toBeNull();
  });
});
