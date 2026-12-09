// The bridge's `onScan`, as the preload exposes it: First look waits on it, so
// it must hand over where the scan stands now, every change after, never an
// older state over a newer one, and say so when the main process is too old
// to tell (or the page would wait on "Reading" for ever).

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CHANNELS, RESTART_HARBOR, type HarborBridge, type ScanState } from '../bridge.js';

type Handler = (event: unknown, state: ScanState) => void;

const hoisted = vi.hoisted(() => ({
  exposed: null as unknown,
  /** What the fake main answers for "where is the scan now"; undefined: no handler (an old main). */
  now: undefined as (() => Promise<unknown>) | undefined,
  listeners: new Map<string, Set<Handler>>(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown) => {
      hoisted.exposed = api;
    },
  },
  ipcRenderer: {
    invoke: async (channel: string) => {
      if (channel === 'harbor:scan-state-now' && hoisted.now !== undefined) return hoisted.now();
      throw new Error(`Error invoking remote method '${channel}': Error: No handler registered for '${channel}'`);
    },
    send: vi.fn(),
    on: (channel: string, handler: Handler) => {
      const set = hoisted.listeners.get(channel) ?? new Set<Handler>();
      set.add(handler);
      hoisted.listeners.set(channel, set);
    },
    removeListener: (channel: string, handler: Handler) => {
      hoisted.listeners.get(channel)?.delete(handler);
    },
  },
}));

/** Main sends a scan state, as `webContents.send` would. */
function send(state: ScanState): void {
  for (const handler of hoisted.listeners.get(CHANNELS.scanState) ?? []) handler({}, state);
}

/** Let the pending "where is it now" answer arrive. */
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

let bridge: HarborBridge;

beforeEach(async () => {
  hoisted.listeners.clear();
  hoisted.now = undefined;
  if (hoisted.exposed === null) await import('../preload.js');
  bridge = hoisted.exposed as HarborBridge;
});

describe('onScan', () => {
  it('hands over where the scan stands now, then every change', async () => {
    hoisted.now = async () => ({ seq: 1, state: 'reading' });
    const seen: ScanState[] = [];
    bridge.onScan((state) => seen.push(state));
    await settle();
    send({ seq: 2, state: 'done', agents: { claude: 120, codex: 40 } });
    expect(seen).toEqual([
      { seq: 1, state: 'reading' },
      { seq: 2, state: 'done', agents: { claude: 120, codex: 40 } },
    ]);
  });

  it('drops an answer older than a change it already passed on', async () => {
    let answer: (state: ScanState) => void = () => undefined;
    hoisted.now = () => new Promise((done) => (answer = done));
    const seen: ScanState[] = [];
    bridge.onScan((state) => seen.push(state));
    send({ seq: 3, state: 'done', agents: { claude: 5 } });
    answer({ seq: 2, state: 'reading' });
    await settle();
    expect(seen).toEqual([{ seq: 3, state: 'done', agents: { claude: 5 } }]);
  });

  it('passes on a failed scan with its words', async () => {
    hoisted.now = async () => ({ seq: 1, state: 'reading' });
    const seen: ScanState[] = [];
    bridge.onScan((state) => seen.push(state));
    await settle();
    send({ seq: 2, state: 'failed', error: 'The scan took more than 5 minutes and was stopped. Try Scan now again.' });
    expect(seen.at(-1)).toEqual({
      seq: 2,
      state: 'failed',
      error: 'The scan took more than 5 minutes and was stopped. Try Scan now again.',
    });
  });

  it('says to restart Harbor when the running main process has no scan state', async () => {
    const seen: ScanState[] = [];
    bridge.onScan((state) => seen.push(state));
    await settle();
    expect(seen).toEqual([{ seq: 0, state: 'failed', error: RESTART_HARBOR }]);
  });

  it('passes on nothing when main will not tell this page (null)', async () => {
    hoisted.now = async () => null;
    const seen: ScanState[] = [];
    bridge.onScan((state) => seen.push(state));
    await settle();
    expect(seen).toEqual([]);
  });

  it('stops after unsubscribe, the late answer included', async () => {
    let answer: (state: ScanState) => void = () => undefined;
    hoisted.now = () => new Promise((done) => (answer = done));
    const seen: ScanState[] = [];
    const stop = bridge.onScan((state) => seen.push(state));
    stop();
    answer({ seq: 1, state: 'reading' });
    send({ seq: 2, state: 'done', agents: {} });
    await settle();
    expect(seen).toEqual([]);
    expect(hoisted.listeners.get(CHANNELS.scanState)?.size ?? 0).toBe(0);
  });
});
