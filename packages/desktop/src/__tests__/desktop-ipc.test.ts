// A page reloaded (Cmd+R) after an update gets the new preload while the main
// process that started before the update keeps running: a call it has no handler
// for must say "Restart Harbor", never Electron's raw IPC line. And the list of
// calls main says it answers (`capabilities`) must be the handlers it registers.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  CHANNELS,
  mainCapabilities,
  plainInvoke,
  plainIpcError,
  RESTART_HARBOR,
  RestartNeededError,
  type HarborBridge,
} from '../bridge.js';

/** The line Electron's renderer throws when the main process has no handler. */
const NO_HANDLER = (channel: string): Error =>
  new Error(`Error invoking remote method '${channel}': Error: No handler registered for '${channel}'`);

const hoisted = vi.hoisted(() => ({
  exposed: null as unknown,
  /** Channels the fake (older) main process answers. */
  handled: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown) => {
      hoisted.exposed = api;
    },
  },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => {
      const handler = hoisted.handled.get(channel);
      if (handler === undefined) {
        throw new Error(`Error invoking remote method '${channel}': Error: No handler registered for '${channel}'`);
      }
      return handler(...args);
    },
    send: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

describe('a failed IPC call, as the page reads it', () => {
  it('turns a missing handler into the restart line', () => {
    const error = plainIpcError(NO_HANDLER('harbor:hide-project'));
    expect(error).toBeInstanceOf(RestartNeededError);
    expect(error.message).toBe('Restart Harbor to get this. It was added in this update.');
  });

  it("drops Electron's prefix from any other error and keeps what went wrong", () => {
    const error = plainIpcError(new Error("Error invoking remote method 'harbor:undo': Error: disk full"));
    expect(error.message).toBe('disk full');
    expect(plainIpcError(new Error('plain words')).message).toBe('plain words');
  });

  it('wraps an invoke so it rejects with the plain error', async () => {
    const invoke = plainInvoke(async (channel) => {
      throw NO_HANDLER(channel);
    });
    await expect(invoke(CHANNELS.hideProject, 'stocks')).rejects.toThrow(RESTART_HARBOR);
  });
});

describe('the new preload against an old main process', () => {
  let bridge: HarborBridge;

  beforeAll(async () => {
    // The old main answers what it had before the project calls, and no `capabilities`.
    hoisted.handled.set(CHANNELS.editors, () => ({ found: ['Cursor'], chosen: 'Cursor' }));
    hoisted.handled.set(CHANNELS.undo, () => {
      throw new Error('Harbor could not find that change in History.');
    });
    await import('../preload.js');
    bridge = hoisted.exposed as HarborBridge;
  });

  it('says to restart Harbor for Remove, never the raw "No handler registered" line', async () => {
    const failure = await bridge.hideProject('stocks').then(
      () => null,
      (err: unknown) => err as Error
    );
    expect(failure?.message).toBe(RESTART_HARBOR);
    expect(failure?.message).not.toMatch(/No handler|remote method/);
  });

  it('says the same for every new call, the list of calls included', async () => {
    for (const call of [
      () => bridge.showProject('/x/stocks'),
      () => bridge.hiddenProjects(),
      () => bridge.listedProjects(),
      () => bridge.capabilities(),
    ]) {
      await expect(call()).rejects.toThrow(RESTART_HARBOR);
    }
  });

  it('still answers the calls the old main has', async () => {
    await expect(bridge.editors()).resolves.toEqual({ found: ['Cursor'], chosen: 'Cursor' });
  });
});

describe("main's list of calls", () => {
  const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'main.ts'), 'utf8');

  it('names a handler main.ts registers for each, so the page can trust it', () => {
    for (const name of mainCapabilities()) {
      expect(main, `main.ts registers CHANNELS.${name}`).toMatch(new RegExp(`ipcMain\\.(handle|on)\\(\\s*CHANNELS\\.${name}\\b`));
    }
  });

  it('lists the project calls and itself, not the channel main only sends on', () => {
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['hideProject', 'showProject', 'hiddenProjects', 'listedProjects', 'openProject', 'capabilities']));
    expect(mainCapabilities()).not.toContain('scanState');
  });
});
