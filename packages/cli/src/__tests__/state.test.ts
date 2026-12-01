import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type StateModule = typeof import('../state.js');
type SyncedConfig = import('../state.js').SyncedConfig;

let home: string;
let state: StateModule;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-state-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  state = await import('../state.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function cfg(over: Partial<SyncedConfig> = {}): SyncedConfig {
  return {
    apiBase: 'https://a/v1',
    origins: [],
    pause: state.EMPTY_PAUSE,
    receipt: true,
    toolGuard: true,
    ...over,
  };
}

describe('resolveArms', () => {
  const origin = 'https://github.com/acme/repo';

  it('defaults both arms on when nothing is paused', () => {
    expect(state.resolveArms(state.EMPTY_PAUSE, origin)).toEqual({
      recall: true,
      capture: true,
    });
  });

  it("'off' stops both arms", () => {
    expect(
      state.resolveArms({ global: null, repos: { [origin]: 'off' } }, origin)
    ).toEqual({ recall: false, capture: false });
  });

  it("'capture' keeps recall and stops recording", () => {
    expect(
      state.resolveArms({ global: null, repos: { [origin]: 'capture' } }, origin)
    ).toEqual({ recall: true, capture: false });
  });

  it('a global pause reaches a repo with no entry of its own', () => {
    expect(state.resolveArms({ global: 'off', repos: {} }, origin)).toEqual({
      recall: false,
      capture: false,
    });
  });

  // The reason `'on'` is a stored value rather than an absence: absence means
  // inherit, so without it `harbor on` could never beat `harbor off --global`.
  it("an explicit repo 'on' beats a global pause", () => {
    expect(
      state.resolveArms({ global: 'off', repos: { [origin]: 'on' } }, origin)
    ).toEqual({ recall: true, capture: true });
  });

  it('leaves other repos alone', () => {
    const pause = { global: null, repos: { [origin]: 'off' as const } };
    expect(state.resolveArms(pause, 'https://github.com/acme/other')).toEqual({
      recall: true,
      capture: true,
    });
  });
});

describe('readSyncedConfig', () => {
  it('returns null for an absent, malformed, or shapeless file', async () => {
    expect(await state.readSyncedConfig()).toBeNull();
    await writeFile(join(home, 'synced-origins.json'), 'not json');
    expect(await state.readSyncedConfig()).toBeNull();
    await writeFile(join(home, 'synced-origins.json'), '{"origins":[]}');
    expect(await state.readSyncedConfig()).toBeNull();
  });

  /**
   * The two nulls a reader must not be shown as
   * one sentence. `status` and `doctor` blamed the binding for a truncated
   * `synced-origins.json`, which is a fact about this machine's disk.
   */
  it('tells an absent allowlist apart from a damaged one', async () => {
    expect(await state.readSyncedConfigWithHealth()).toEqual({
      config: null,
      health: 'missing',
    });

    // What an interrupted write leaves: valid JSON up to the cut.
    await writeFile(
      join(home, 'synced-origins.json'),
      '{"apiBase":"https://a/v1","origins":["https://github.com/acme/re'
    );
    expect((await state.readSyncedConfigWithHealth()).health).toBe('damaged');

    await writeFile(join(home, 'synced-origins.json'), '');
    expect((await state.readSyncedConfigWithHealth()).health).toBe('damaged');

    // Parses, but says nothing this reader can use.
    await writeFile(join(home, 'synced-origins.json'), '{"origins":[]}');
    expect((await state.readSyncedConfigWithHealth()).health).toBe('damaged');

    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://a/v1', origins: [] })
    );
    expect((await state.readSyncedConfigWithHealth()).health).toBe('ok');
  });

  it('normalises origins so an ssh remote matches its https binding', async () => {
    await state.updateSyncedConfig(() => (cfg({ apiBase: 'https://api.example/v1', origins: ['git@github.com:Acme/Repo.git'] })));
    const config = await state.readSyncedConfig();
    expect(config?.origins).toEqual(['https://github.com/acme/repo']);
  });

  // Someone who turned capture off does not expect an update to turn it on.
  it('honours the pre-pause `capture: false` boolean as a global capture pause', async () => {
    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://a/v1', origins: [], capture: false })
    );
    const config = await state.readSyncedConfig();
    expect(config?.pause.global).toBe('capture');
  });

  it('ignores unknown pause modes rather than throwing', async () => {
    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({
        apiBase: 'https://a/v1',
        origins: [],
        pause: { global: 'nonsense', repos: { 'https://x/y': 'also-nonsense' } },
      })
    );
    const config = await state.readSyncedConfig();
    expect(config?.pause).toEqual({ global: null, repos: {} });
  });
});

describe('updateSyncedConfig', () => {
  it('omits an empty pause block from the file', async () => {
    await state.updateSyncedConfig(() => (cfg()));
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw).not.toHaveProperty('pause');
  });

  it('preserves the pause block across an origins rewrite', async () => {
    await state.updateSyncedConfig(() => (cfg({ origins: ['https://github.com/acme/repo'], pause: { global: null, repos: { 'https://github.com/acme/repo': 'off' } } })));
    await state.updateSyncedConfig((current) => ({
      ...current,
      origins: ['https://github.com/acme/other'],
    }));
    const config = await state.readSyncedConfig();
    expect(config?.origins).toEqual(['https://github.com/acme/other']);
    expect(config?.pause.repos).toEqual({
      'https://github.com/acme/repo': 'off',
    });
  });

  it('loses no edit under concurrent read-modify-write', async () => {
    await state.updateSyncedConfig(() => (cfg()));
    await Promise.all(
      Array.from({ length: 20 }, (_unused, i) =>
        state.updateSyncedConfig((current) => ({
          ...current,
          origins: [...current.origins, `https://github.com/acme/repo-${i}`],
        }))
      )
    );
    const config = await state.readSyncedConfig();
    expect(config?.origins).toHaveLength(20);
  });
});

describe('toolGuard', () => {
  it('survives an unrelated write to the same file', async () => {
    await state.updateSyncedConfig(() => (cfg({ origins: ['https://github.com/acme/repo'], toolGuard: false })));
    // Any command that read-modify-writes the config. This is the exact
    // sequence that erased a hand-edited key before this test existed.
    await state.updateSyncedConfig((current) => ({
      ...current,
      origins: ['https://github.com/acme/other'],
    }));
    expect((await state.readSyncedConfig())?.toolGuard).toBe(false);
  });

  it('defaults ON, and writes no key while it is', async () => {
    await state.updateSyncedConfig(() => (cfg()));
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw).not.toHaveProperty('toolGuard');
    expect((await state.readSyncedConfig())?.toolGuard).toBe(true);
  });

  it('writes the literal the hook tests for', async () => {
    await state.updateSyncedConfig(() => (cfg({ toolGuard: false })));
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw.toolGuard).toBe(false);
  });

  it.each([['true'], [1], [{}], [['x']], ['false'], [0], [null]])(
    'is not disarmed by %j',
    async (value) => {
      await writeFile(
        join(home, 'synced-origins.json'),
        JSON.stringify({ apiBase: 'https://a/v1', origins: [], toolGuard: value })
      );
      expect((await state.readSyncedConfig())?.toolGuard).toBe(true);
    }
  );

  it('is disarmed by the literal false, and by nothing else', async () => {
    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://a/v1', origins: [], toolGuard: false })
    );
    expect((await state.readSyncedConfig())?.toolGuard).toBe(false);
  });
});

describe('receipt', () => {
  it('defaults ON, and writes no key while it is', async () => {
    await state.updateSyncedConfig(() => cfg());
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw).not.toHaveProperty('receipt');
    expect((await state.readSyncedConfig())?.receipt).toBe(true);
  });

  // `_shared.mjs` tests `cfg.receipt !== false`; assert the bytes, not our reader.
  it('writes the literal the hook tests for, and keeps it through a rewrite', async () => {
    await state.updateSyncedConfig(() => cfg({ receipt: false }));
    await state.updateSyncedConfig((current) => ({
      ...current,
      origins: ['https://github.com/acme/other'],
    }));
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw.receipt).toBe(false);
    expect((await state.readSyncedConfig())?.receipt).toBe(false);
  });

  it('reads an opt-in file written before 0.6.12 as on', async () => {
    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({ apiBase: 'https://a/v1', origins: [], receipt: true })
    );
    expect((await state.readSyncedConfig())?.receipt).toBe(true);
  });

  it.each([['false'], [0], [{}], [null]])(
    'is not switched off by %j',
    async (value) => {
      await writeFile(
        join(home, 'synced-origins.json'),
        JSON.stringify({ apiBase: 'https://a/v1', origins: [], receipt: value })
      );
      expect((await state.readSyncedConfig())?.receipt).toBe(true);
    }
  );
});

/**
 * Work outside a repo: the reserved key on the allowlist turns the hooks on in folders
 * with no remote, and `outsideReposSpace` names where that work goes. The name rides
 * the same CLOSED `serialise` as `receipt`, so it is pinned the same way, and every
 * writer that rebuilds `origins` from the bindings must also clear it.
 */
describe('outsideReposSpace', () => {
  const OUTSIDE = 'https://outside-repos.harbor.invalid';
  const binding = (originUrl: string, spaceName: string | null) => ({ originUrl, spaceName });

  it('keeps the name through an unrelated write, and writes the literal the hook reads', async () => {
    await state.updateSyncedConfig(() => cfg({ origins: [OUTSIDE], outsideReposSpace: 'Research' }));
    await state.updateSyncedConfig((current) => state.withRepoPause(current, OUTSIDE, 'capture'));
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw.outsideReposSpace).toBe('Research');
    expect((await state.readSyncedConfig())?.outsideReposSpace).toBe('Research');
  });

  it('writes no key when there is no name', async () => {
    await state.updateSyncedConfig(() => cfg({ outsideReposSpace: '   ' }));
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw).not.toHaveProperty('outsideReposSpace');
    expect(await state.readSyncedConfig()).not.toHaveProperty('outsideReposSpace');
  });

  it('is set from the reserved binding and cleared when the workspace turns it off', async () => {
    await state.updateSyncedConfig((current) => ({
      ...current,
      apiBase: 'https://a/v1',
      ...state.allowlistFromBindings([binding('https://github.com/acme/api', 'API'), binding(OUTSIDE, 'Research')]),
    }));
    expect((await state.readSyncedConfig())?.outsideReposSpace).toBe('Research');

    await state.updateSyncedConfig((current) => ({
      ...current,
      ...state.allowlistFromBindings([binding('https://github.com/acme/api', 'API')]),
    }));
    const config = await state.readSyncedConfig();
    expect(config?.origins).toEqual(['https://github.com/acme/api']);
    expect(config).not.toHaveProperty('outsideReposSpace');
  });

  it('reads on, paused and off from the allowlist and the pause', () => {
    expect(state.outsideReposState(null)).toBe('off');
    expect(state.outsideReposState(cfg({ origins: ['https://github.com/acme/api'] }))).toBe('off');
    expect(state.outsideReposState(cfg({ origins: [OUTSIDE] }))).toBe('on');
    const paused = state.withRepoPause(cfg({ origins: [OUTSIDE] }), OUTSIDE, 'off');
    expect(state.outsideReposState(paused)).toBe('paused');
    // A capture pause keeps recall, so the folder is still on.
    expect(state.outsideReposState(state.withRepoPause(cfg({ origins: [OUTSIDE] }), OUTSIDE, 'capture'))).toBe('on');
  });
});

describe('the retired shape opt-in', () => {
  it('drops an old shareShapes key on the next write', async () => {
    await writeFile(
      join(home, 'synced-origins.json'),
      JSON.stringify({
        apiBase: 'https://a/v1',
        origins: [],
        shareShapes: true,
        shapesUploadedAt: '2026-09-06T10:00:00.000Z',
      })
    );
    await state.updateSyncedConfig((current) => ({ ...current, receipt: false }));
    const raw = JSON.parse(
      await readFile(join(home, 'synced-origins.json'), 'utf8')
    ) as Record<string, unknown>;

    expect(raw).not.toHaveProperty('shareShapes');
    expect(raw).not.toHaveProperty('shapesUploadedAt');
    expect(raw.receipt).toBe(false);
  });
});

