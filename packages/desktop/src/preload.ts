// The only code the page can reach. Sandboxed, so it may require nothing but
// `electron`; esbuild bundles `bridge.ts` in, and its type import is erased.
import { contextBridge, ipcRenderer } from 'electron';

import {
  CHANNELS,
  plainInvoke,
  RESTART_HARBOR,
  type ApplyResult,
  type FindingApplyReply,
  type CheckReply,
  type ConnectReply,
  type EditorChoice,
  type HarborBridge,
  type HiddenReply,
  type ListedProject,
  type ProjectReply,
  type RestoreReply,
  type ScanReply,
  type ScanState,
  type SetupReport,
  type ThreadReply,
  type ThreadsReply,
  type UpdateReply,
  type UsageReply,
  type VersionsReply,
} from './bridge.js';

// Every call made plain: a handler the running main process lacks (a reload after
// an update) says to restart Harbor, never Electron's raw IPC line.
const invoke = plainInvoke((channel, ...args) => ipcRenderer.invoke(channel, ...args));

const bridge: HarborBridge = {
  // A sandboxed preload still has `process.platform`.
  platform: process.platform,
  scanNow: async () => {
    const reply = await invoke<ScanReply>(CHANNELS.scanNow);
    if (!reply.ok) throw new Error(reply.error);
  },
  onScan: (listener) => {
    // The newest state wins: the answer to "where is it now" can arrive after
    // a change event sent later.
    let seen = -1;
    let subscribed = true;
    const deliver = (state: ScanState | null): void => {
      if (!subscribed || state === null || state.seq <= seen) return;
      seen = state.seq;
      listener(state);
    };
    const handler = (_event: unknown, state: ScanState): void => deliver(state);
    ipcRenderer.on(CHANNELS.scanState, handler);
    // A main process from before this update has no scan state and never
    // sends one: say so, or the page would wait on "Reading" for ever.
    void invoke<ScanState | null>(CHANNELS.scanStateNow).then(deliver, (err: unknown) =>
      deliver({ seq: 0, state: 'failed', error: err instanceof Error ? err.message : RESTART_HARBOR })
    );
    return () => {
      subscribed = false;
      ipcRenderer.removeListener(CHANNELS.scanState, handler);
    };
  },
  applyChanges: (changes) => invoke<ApplyResult>(CHANNELS.applyChanges, changes),
  applyFinding: (findingId, changes) => invoke<FindingApplyReply>(CHANNELS.applyFinding, findingId, changes),
  undo: (historyId) => invoke<{ ok: boolean }>(CHANNELS.undo, historyId),
  addProject: () => invoke<ConnectReply>(CHANNELS.addProject),
  connectProject: (id) => invoke<ConnectReply>(CHANNELS.connectProject, id),
  bindProject: (id, spaceId) => invoke<ConnectReply>(CHANNELS.bindProject, id, spaceId),
  listedProjects: () => invoke<ListedProject[]>(CHANNELS.listedProjects),
  openProject: (id, where) => {
    ipcRenderer.send(CHANNELS.openProject, id, where);
  },
  hideProject: (id) => invoke<ProjectReply>(CHANNELS.hideProject, id),
  showProject: (path) => invoke<ProjectReply>(CHANNELS.showProject, path),
  hiddenProjects: () => invoke<HiddenReply>(CHANNELS.hiddenProjects),
  openPath: (path) => {
    ipcRenderer.send(CHANNELS.openPath, path);
  },
  revealPath: (path) => {
    ipcRenderer.send(CHANNELS.revealPath, path);
  },
  editors: () => invoke<EditorChoice>(CHANNELS.editors),
  setEditor: (name) => invoke<EditorChoice>(CHANNELS.setEditor, name),
  capabilities: () => invoke<string[]>(CHANNELS.capabilities),
  doctor: () => invoke<SetupReport>(CHANNELS.doctor),
  runUpdate: () => invoke<UpdateReply>(CHANNELS.runUpdate),
  checkCommand: (command, projectId) => invoke<CheckReply>(CHANNELS.checkCommand, command, projectId),
  fileVersions: (query) => invoke<VersionsReply>(CHANNELS.fileVersions, query),
  restoreVersions: (ids, historyId) => invoke<RestoreReply>(CHANNELS.restoreVersions, ids, historyId),
  usageCount: () => invoke<UsageReply>(CHANNELS.usageCount),
  setUsageCount: (on) => invoke<UsageReply>(CHANNELS.setUsageCount, on),
  threads: () => invoke<ThreadsReply>(CHANNELS.threads),
  thread: (id) => invoke<ThreadReply>(CHANNELS.thread, id),
};

contextBridge.exposeInMainWorld('harbor', bridge);
