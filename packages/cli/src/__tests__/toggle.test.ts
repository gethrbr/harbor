// `harbor on` / `off`, against a real git repo and a real config file.
//
// The interesting cases are all about precedence, because that is where a
// toggle stops being obvious: what does a repo-level `on` mean when the machine
// is globally paused, and does `--global on` quietly undo repo-level decisions
// the user typed one at a time?

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ToggleModule = typeof import('../commands/toggle.js');
type StateModule = typeof import('../state.js');

let home: string;
let repo: string;
let toggle: ToggleModule;
let state: StateModule;

const ORIGIN = 'https://github.com/acme/repo';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-toggle-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  toggle = await import('../commands/toggle.js');
  state = await import('../state.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe('off', () => {
  it('bare off stops both arms for this repo only', async () => {
    const result = await toggle.runOff({ cwd: repo });
    expect(result).toEqual({
      scope: 'repo',
      originUrl: ORIGIN,
      recall: false,
      capture: false,
      receipt: true,
    });
    const config = await state.readSyncedConfig();
    expect(state.resolveArms(config!.pause, 'https://github.com/acme/other')).toEqual(
      { recall: true, capture: true }
    );
  });

  it('--capture keeps recall and stops recording', async () => {
    const result = await toggle.runOff({ cwd: repo, captureOnly: true });
    expect(result.recall).toBe(true);
    expect(result.capture).toBe(false);
  });

  it('--global reaches every repo', async () => {
    const result = await toggle.runOff({ cwd: repo, global: true });
    expect(result.scope).toBe('global');
    const config = await state.readSyncedConfig();
    expect(state.resolveArms(config!.pause, 'https://github.com/anyone/at-all')).toEqual(
      { recall: false, capture: false }
    );
  });

});

describe('a folder with no git remote', () => {
  const OUTSIDE = 'https://outside-repos.harbor.invalid';
  let plain: string;

  beforeEach(async () => {
    plain = await mkdtemp(join(tmpdir(), 'harbor-plain-'));
  });

  afterEach(async () => {
    await rm(plain, { recursive: true, force: true });
  });

  /** The workspace's choice as `init`/`bind`/the hooks' refresh leave it on this machine. */
  async function workspaceSendsItTo(space: string | null): Promise<void> {
    await writeFile(join(home, 'auth.json'), JSON.stringify({ runnerToken: 'x.y.z', workspaceId: 'ws_1', apiUrl: 'https://a/v1' }));
    await state.updateSyncedConfig((current) => ({
      ...current,
      apiBase: 'https://a/v1',
      origins: space === null ? [ORIGIN] : [ORIGIN, OUTSIDE],
      outsideReposSpace: space ?? undefined,
    }));
  }

  it('off pauses work outside a repo on this machine, and no repo with it', async () => {
    await workspaceSendsItTo('Research');
    const result = await toggle.runOff({ cwd: plain });

    expect(result).toEqual({
      scope: 'outside',
      originUrl: OUTSIDE,
      recall: false,
      capture: false,
      receipt: true,
      workspaceOn: true,
    });
    const config = await state.readSyncedConfig();
    expect(config!.pause.repos).toEqual({ [OUTSIDE]: 'off' });
    expect(state.resolveArms(config!.pause, ORIGIN)).toEqual({ recall: true, capture: true });
    // The workspace's choice is untouched: this is a pause, not a setting.
    expect(config!.origins).toContain(OUTSIDE);
    expect(config!.outsideReposSpace).toBe('Research');
    expect(toggle.renderToggle(result)).toBe(
      'Harbor is off in folders outside a repo on this machine. Run `harbor on` in one of them to turn it back on.'
    );
  });

  it('on resumes it, and says so', async () => {
    await workspaceSendsItTo('Research');
    await toggle.runOff({ cwd: plain });
    const result = await toggle.runOn({ cwd: plain });

    expect(result.recall).toBe(true);
    expect(result.capture).toBe(true);
    const config = await state.readSyncedConfig();
    expect(config!.pause.repos).toEqual({});
    expect(toggle.renderToggle(result)).toBe('Harbor is on again in folders outside a repo on this machine.');
  });

  it('on says how to turn it on when the workspace sends such work nowhere', async () => {
    await workspaceSendsItTo(null);
    const result = await toggle.runOn({ cwd: plain });

    expect(result.workspaceOn).toBe(false);
    expect(toggle.renderToggle(result)).toBe(
      'Harbor is off in folders outside a repo. To turn it on in one, make it a git repo ' +
        '(git init, then a first commit), then harbor bind.'
    );
  });

  it('on with no sign-in says Harbor is not set up here, not who can turn it on', async () => {
    const result = await toggle.runOn({ cwd: plain });

    expect(toggle.renderToggle(result)).toBe(
      'Harbor is not set up on this machine yet, so it sends your agent nothing anywhere. Run harbor local to set it up.'
    );
  });

  it('off --capture keeps recall and stops recording there', async () => {
    await workspaceSendsItTo('Research');
    const result = await toggle.runOff({ cwd: plain, captureOnly: true });

    expect(result).toMatchObject({ scope: 'outside', recall: true, capture: false });
    expect(toggle.renderToggle(result)).toBe('Folders outside a repo on this machine: recall on, recording off.');
  });

  it('counts a git repo with no remote as outside a repo too', async () => {
    execFileSync('git', ['init', '-q'], { cwd: plain });
    const result = await toggle.runOff({ cwd: plain });

    expect(result.scope).toBe('outside');
    expect(result.originUrl).toBe(OUTSIDE);
  });

  describe('in the home folder itself', () => {
    beforeEach(() => {
      vi.stubEnv('HOME', plain);
    });

    it('off writes nothing and says it is already off', async () => {
      await workspaceSendsItTo('Research');
      const result = await toggle.runOff({ cwd: plain });

      expect(result).toMatchObject({ scope: 'home', recall: false, capture: false, asked: 'off' });
      expect((await state.readSyncedConfig())!.pause).toEqual({ global: null, repos: {} });
      expect(toggle.renderToggle(result)).toBe('Harbor is already off in your home folder.');
    });

    it('on lifts no pause, and sends the person to a folder inside it', async () => {
      await workspaceSendsItTo('Research');
      await state.updateSyncedConfig((current) => state.withRepoPause(current, OUTSIDE, 'off'));
      const result = await toggle.runOn({ cwd: plain });

      expect((await state.readSyncedConfig())!.pause.repos).toEqual({ [OUTSIDE]: 'off' });
      expect(toggle.renderToggle(result)).toBe(
        'Harbor stays off in your home folder. Start your agent in a folder inside it to use the "Research" Space.'
      );
    });

    it('on describes the Space when its name never reached this machine', async () => {
      await workspaceSendsItTo('Research');
      await state.updateSyncedConfig((current) => ({ ...current, outsideReposSpace: undefined }));

      expect(toggle.renderToggle(await toggle.runOn({ cwd: plain }))).toBe(
        'Harbor stays off in your home folder. Start your agent in a folder inside it to use the Space you chose for work outside a repo.'
      );
    });

    it("on gives the workspace's off line when it sends such work nowhere", async () => {
      await workspaceSendsItTo(null);

      expect(toggle.renderToggle(await toggle.runOn({ cwd: plain }))).toBe(
        'Harbor is off in folders outside a repo. To turn it on in one, make it a git repo ' +
          '(git init, then a first commit), then harbor bind.'
      );
    });

    it('still reaches the whole machine with --global', async () => {
      const result = await toggle.runOff({ cwd: plain, global: true });

      expect(result.scope).toBe('global');
      expect((await state.readSyncedConfig())!.pause.global).toBe('off');
    });
  });

  it('never pauses the reserved key from inside a repo', async () => {
    await workspaceSendsItTo('Research');
    await toggle.runOff({ cwd: repo });

    const config = await state.readSyncedConfig();
    expect(config!.pause.repos).toEqual({ [ORIGIN]: 'off' });
  });
});

describe('--receipt', () => {
  it('on --receipt opts in and leaves BOTH arms alone', async () => {
    const result = await toggle.runOn({ cwd: repo, receiptOnly: true });
    expect(result).toEqual({
      scope: 'receipt',
      originUrl: ORIGIN,
      recall: true,
      capture: true,
      receipt: true,
    });
    const config = await state.readSyncedConfig();
    expect(config!.receipt).toBe(true);
    expect(state.resolveArms(config!.pause, ORIGIN)).toEqual({
      recall: true,
      capture: true,
    });
  });

  it('survives an unrelated write to the same file', async () => {
    await toggle.runOn({ cwd: repo, receiptOnly: true });
    // Any other command that read-modify-writes the config. This is the exact
    // sequence that would erase a hand-edited key.
    await toggle.runOff({ cwd: repo, captureOnly: true });
    const config = await state.readSyncedConfig();
    expect(config!.receipt).toBe(true);
    expect(config!.pause.repos[ORIGIN]).toBe('capture');
  });

  it('off --receipt takes it away without un-pausing anything', async () => {
    await toggle.runOff({ cwd: repo });
    await toggle.runOn({ cwd: repo, receiptOnly: true });
    const result = await toggle.runOff({ cwd: repo, receiptOnly: true });
    expect(result.receipt).toBe(false);
    // The repo is still paused: `--receipt` must not be a back door to `on`.
    expect(result.recall).toBe(false);
    const config = await state.readSyncedConfig();
    expect(config!.pause.repos[ORIGIN]).toBe('off');
  });

  it('defaults ON, and writes the key only to turn it off', async () => {
    const off = await toggle.runOff({ cwd: repo, receiptOnly: true });
    expect(off.receipt).toBe(false);
    expect(JSON.parse(await readFile(join(home, 'synced-origins.json'), 'utf8')).receipt).toBe(false);
    const on = await toggle.runOn({ cwd: repo, receiptOnly: true });
    expect(on.receipt).toBe(true);
    expect(JSON.parse(await readFile(join(home, 'synced-origins.json'), 'utf8'))).not.toHaveProperty('receipt');
  });

  it('works outside a git repo, because it is a machine setting', async () => {
    // The two arms need a repo to resolve against; the receipt does not, and it
    // stays a machine setting here rather than a pause of work outside a repo.
    const plain = await mkdtemp(join(tmpdir(), 'harbor-plain-'));
    try {
      const result = await toggle.runOn({ cwd: plain, receiptOnly: true });
      expect(result.receipt).toBe(true);
      expect(result.originUrl).toBeNull();
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('says what it did, and re-states the arms it did not touch', () => {
    const off = toggle.renderToggle({
      scope: 'receipt',
      originUrl: ORIGIN,
      recall: true,
      capture: true,
      receipt: false,
    });
    expect(off).toContain('receipt is off');
    expect(off).toContain('recall on, recording on');
    const on = toggle.renderToggle({
      scope: 'receipt',
      originUrl: ORIGIN,
      recall: true,
      capture: true,
      receipt: true,
    });
    expect(on).toContain('receipt is on');
  });
});

describe('on', () => {
  it('resumes a repo it paused, and leaves the file tidy', async () => {
    await toggle.runOff({ cwd: repo });
    const result = await toggle.runOn({ cwd: repo });
    expect(result).toEqual({
      scope: 'repo',
      originUrl: ORIGIN,
      recall: true,
      capture: true,
      receipt: true,
    });
    // Nothing keeps it paused, so the entry is removed rather than left as a
    // permanent override that would ignore a future `--global` pause.
    const config = await state.readSyncedConfig();
    expect(config!.pause.repos).toEqual({});
  });

  // The reason `'on'` is a real stored mode. Without it this command writes
  // nothing, resolves to the global pause, and appears to have done nothing.
  it('beats a global pause, as an explicit override', async () => {
    await toggle.runOff({ cwd: repo, global: true });
    const result = await toggle.runOn({ cwd: repo });
    expect(result.recall).toBe(true);
    expect(result.capture).toBe(true);
    const config = await state.readSyncedConfig();
    expect(config!.pause.global).toBe('off');
    expect(config!.pause.repos[ORIGIN]).toBe('on');
  });

  it('--global clears the machine pause but keeps repo decisions', async () => {
    await toggle.runOff({ cwd: repo }); // this repo, deliberately
    await toggle.runOff({ cwd: repo, global: true }); // and then everything
    const result = await toggle.runOn({ cwd: repo, global: true });
    expect(result.scope).toBe('global');
    const config = await state.readSyncedConfig();
    expect(config!.pause.global).toBeNull();
    expect(config!.pause.repos[ORIGIN]).toBe('off');
  });
});

describe('renderToggle', () => {
  it('says paused, on purpose: never anything that reads as an error', () => {
    expect(
      toggle.renderToggle({
        scope: 'repo',
        originUrl: ORIGIN,
        recall: false,
        capture: false,
        receipt: true,
      })
    ).toContain('paused');
    expect(
      toggle.renderToggle({
        scope: 'global',
        originUrl: null,
        recall: true,
        capture: false,
        receipt: true,
      })
    ).toContain('recording off');
  });
});
