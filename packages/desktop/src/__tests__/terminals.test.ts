import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import {
  ensureSpawnHelper,
  loginShell,
  MAX_SESSIONS,
  type PtyModule,
  type PtyProcess,
  type TerminalEvent,
  terminalEnv,
  Terminals,
} from '../terminals.js';

const made: string[] = [];
const open: Terminals[] = [];

afterEach(() => {
  for (const terminals of open.splice(0)) terminals.closeAll();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-term-')));
  made.push(dir);
  return dir;
}

/** Terminals over the real node-pty, collecting what the page would hear. */
function realTerminals(shell: { file: string; args: string[] }, env: NodeJS.ProcessEnv = process.env): { terminals: Terminals; events: TerminalEvent[] } {
  const events: TerminalEvent[] = [];
  const terminals = new Terminals({ env, emit: (event) => events.push(event), shell });
  open.push(terminals);
  return { terminals, events };
}

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const output = (events: TerminalEvent[], id: string): string =>
  events.flatMap((event) => (event.kind === 'data' && event.id === id ? [event.data] : [])).join('');

const posix = process.platform !== 'win32';

// Real processes: room for a busy machine.
describe.runIf(posix)('a real shell in a pseudo-terminal', { timeout: 20_000 }, () => {
  it("runs /bin/sh -c 'echo hi' in the chat's folder and reports its exit", async () => {
    const cwd = scratch();
    const { terminals, events } = realTerminals({ file: '/bin/sh', args: ['-c', 'echo hi; pwd'] });
    const reply = await terminals.open({ threadId: 't1', pane: 0, cwd, cols: 80, rows: 24 });
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(reply.session.shell).toBe('sh');
    await until(() => events.some((event) => event.kind === 'exit'));
    const text = output(events, reply.session.id);
    expect(text).toContain('hi\r\n');
    expect(text).toContain(cwd);
    expect(events.at(-1)).toMatchObject({ kind: 'exit', id: reply.session.id, exitCode: 0 });
  });

  it('is a terminal to the program: a tty, TERM set, the app NO_COLOR left out', async () => {
    const cwd = scratch();
    const { terminals, events } = realTerminals(
      { file: '/bin/sh', args: ['-c', 'test -t 1 && echo tty; echo "term=$TERM nc=${NO_COLOR:-none} x=$HARBOR_TEST_VAR"'] },
      { ...process.env, NO_COLOR: '1', HARBOR_TEST_VAR: 'kept' }
    );
    const reply = await terminals.open({ threadId: 't1', pane: 0, cwd, cols: 80, rows: 24 });
    if (!reply.ok) throw new Error(reply.error);
    await until(() => events.some((event) => event.kind === 'exit'));
    const text = output(events, reply.session.id);
    expect(text).toContain('tty');
    expect(text).toContain('term=xterm-256color nc=none x=kept');
  });

  it('takes keys, keeps the shell per chat and pane, and replays its output', async () => {
    const cwd = scratch();
    const { terminals, events } = realTerminals({ file: '/bin/sh', args: [] });
    const first = await terminals.open({ threadId: 'chat-a', pane: 0, cwd, cols: 80, rows: 24 });
    if (!first.ok) throw new Error(first.error);
    terminals.write(first.session.id, 'echo typed-$((40+2))\n');
    await until(() => output(events, first.session.id).includes('typed-42'));

    // The page drew the pane again (another chat, then back): the same shell, with its output.
    const again = await terminals.open({ threadId: 'chat-a', pane: 0, cwd, cols: 100, rows: 30 });
    if (!again.ok) throw new Error(again.error);
    expect(again.session.id).toBe(first.session.id);
    expect(again.session.replay).toContain('typed-42');

    // Another pane, and another chat, get shells of their own.
    const right = await terminals.open({ threadId: 'chat-a', pane: 1, cwd, cols: 80, rows: 24 });
    const other = await terminals.open({ threadId: 'chat-b', pane: 0, cwd, cols: 80, rows: 24 });
    if (!right.ok || !other.ok) throw new Error('did not open');
    expect(new Set([first.session.id, right.session.id, other.session.id]).size).toBe(3);
    expect(terminals.count()).toBe(3);

    // Resizing is passed on: the shell reads the new size.
    terminals.resize(first.session.id, 101, 33);
    terminals.write(first.session.id, 'stty size\n');
    await until(() => output(events, first.session.id).includes('33 101'));
  });

  it('closes one shell from the pane, and every shell when the app quits', async () => {
    const cwd = scratch();
    const { terminals } = realTerminals({ file: '/bin/sh', args: [] });
    const one = await terminals.open({ threadId: 'a', pane: 0, cwd, cols: 80, rows: 24 });
    const two = await terminals.open({ threadId: 'b', pane: 0, cwd, cols: 80, rows: 24 });
    if (!one.ok || !two.ok) throw new Error('did not open');
    const pidOf = (id: string): number => Number(id.split('-').at(-1));
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(terminals.close(one.session.id)).toEqual({ ok: true });
    await until(() => !alive(pidOf(one.session.id)));
    expect(alive(pidOf(two.session.id))).toBe(true);
    terminals.closeAll();
    await until(() => !alive(pidOf(two.session.id)));
    expect(terminals.count()).toBe(0);
    expect(terminals.close(one.session.id)).toEqual({ ok: false });
  });

  it('keeps an ended shell until a fresh one is asked for', async () => {
    const cwd = scratch();
    const { terminals, events } = realTerminals({ file: '/bin/sh', args: ['-c', 'exit 3'] });
    const first = await terminals.open({ threadId: 't', pane: 0, cwd, cols: 80, rows: 24 });
    if (!first.ok) throw new Error(first.error);
    await until(() => events.some((event) => event.kind === 'exit'));
    const kept = await terminals.open({ threadId: 't', pane: 0, cwd, cols: 80, rows: 24 });
    expect(kept.ok && kept.session).toMatchObject({ id: first.session.id, exitCode: 3 });
    const fresh = await terminals.open({ threadId: 't', pane: 0, cwd, cols: 80, rows: 24, fresh: true });
    expect(fresh.ok && fresh.session.id).not.toBe(first.session.id);
  });
});

describe('what the page may ask', () => {
  const fake = (): { terminals: Terminals; spawned: string[] } => {
    const spawned: string[] = [];
    const proc: PtyProcess = {
      pid: 1,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
    };
    const module: PtyModule = {
      spawn: (_file, _args, options) => {
        spawned.push(options.cwd);
        return proc;
      },
    };
    const terminals = new Terminals({ env: {}, emit: () => undefined, load: async () => module, shell: { file: '/bin/sh', args: [] } });
    open.push(terminals);
    return { terminals, spawned };
  };

  it('refuses a request with no chat, a third pane, or a relative or missing folder', async () => {
    const { terminals, spawned } = fake();
    expect(await terminals.open(null)).toMatchObject({ ok: false });
    expect(await terminals.open({ threadId: '', pane: 0, cwd: '/' })).toMatchObject({ ok: false });
    expect(await terminals.open({ threadId: 't', pane: 2, cwd: '/' })).toMatchObject({ ok: false, error: 'A chat has two terminals at most.' });
    expect(await terminals.open({ threadId: 't', pane: 0, cwd: 'relative' })).toMatchObject({ ok: false });
    const gone = await terminals.open({ threadId: 't', pane: 0, cwd: join(scratch(), 'gone') });
    expect(gone).toMatchObject({ ok: false });
    expect(!gone.ok && gone.error).toMatch(/not on this computer any more/);
    expect(spawned).toEqual([]);
  });

  it(`opens ${MAX_SESSIONS} shells at most`, async () => {
    const { terminals } = fake();
    const cwd = scratch();
    for (let index = 0; index < MAX_SESSIONS; index += 1) {
      expect((await terminals.open({ threadId: `t${index}`, pane: 0, cwd })).ok).toBe(true);
    }
    expect(await terminals.open({ threadId: 'one-more', pane: 0, cwd })).toMatchObject({ ok: false });
  });

  it('says plainly when node-pty cannot load, and tries again next time', async () => {
    let tries = 0;
    const terminals = new Terminals({
      env: {},
      emit: () => undefined,
      load: async () => {
        tries += 1;
        throw new Error('no prebuild for this system');
      },
    });
    const cwd = scratch();
    const reply = await terminals.open({ threadId: 't', pane: 0, cwd });
    expect(reply).toEqual({ ok: false, error: 'The terminal could not start on this computer: no prebuild for this system' });
    await terminals.open({ threadId: 't', pane: 0, cwd });
    expect(tries).toBe(2);
  });

  it('has its channels in the bridge, answered by main', () => {
    expect(CHANNELS.terminalOpen).toBe('harbor:terminal-open');
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['terminalOpen', 'terminalWrite', 'terminalResize', 'terminalClose']));
    expect(mainCapabilities()).not.toContain('terminalEvent');
  });
});

describe('the shell and its environment', () => {
  it("uses the person's SHELL as a login shell, else the account's, else the system's", () => {
    expect(loginShell({ SHELL: '/bin/sh' }, 'darwin', () => null)).toEqual({ file: '/bin/sh', args: ['-l'] });
    expect(loginShell({ SHELL: 'zsh' }, 'linux', () => '/bin/sh')).toEqual({ file: '/bin/sh', args: ['-l'] });
    expect(loginShell({ SHELL: '/nope/zsh' }, 'linux', () => null).args).toEqual(['-l']);
    expect(loginShell({}, 'win32').file).toBe('powershell.exe');
  });

  it('sets TERM and a UTF-8 locale, and leaves out NO_COLOR and Electron', () => {
    const env = terminalEnv({ PATH: '/bin', NO_COLOR: '1', ELECTRON_RUN_AS_NODE: '1', HOME: '/h' });
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/h', TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8' });
    expect(env).not.toHaveProperty('NO_COLOR');
    expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    expect(terminalEnv({ LANG: 'he_IL.UTF-8' })['LANG']).toBe('he_IL.UTF-8');
  });

  it.runIf(posix)("makes node-pty's spawn-helper executable", () => {
    const dir = scratch();
    const helperDir = join(dir, 'prebuilds', `${process.platform}-${process.arch}`);
    mkdirSync(helperDir, { recursive: true });
    const helper = join(helperDir, 'spawn-helper');
    writeFileSync(helper, '');
    chmodSync(helper, 0o644);
    ensureSpawnHelper(dir);
    expect(statSync(helper).mode & 0o111).not.toBe(0);
  });
});
