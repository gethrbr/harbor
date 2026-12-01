import { describe, expect, it } from 'vitest';

import {
  codexHookHash,
  mergeHooks,
  mergeHookTrust,
  ourCodexHooks,
  tallyHookTrust,
} from '../providers/codex.js';

const DIR = '/opt/harbor/bin';
const HOOKS_JSON = '/h/.codex/hooks.json';
const PATHS = {
  contextHookPath: `${DIR}/session-context.mjs`,
  reportHookPath: `${DIR}/session-report.mjs`,
  captureHookPath: `${DIR}/session-capture.mjs`,
  toolContextHookPath: `${DIR}/session-toolcontext.mjs`,
  compactHookPath: `${DIR}/session-compact.mjs`,
};

/** Codex 0.163.0 `hooks/list`, `currentHash` per key tail. */
const CODEX_0_163_0: Record<string, string> = {
  'pre_tool_use:0:0': 'sha256:fd949e3a5a532589c72678a851d38d88dd6f7f30b066b682f188590d7c482f5c',
  'post_tool_use:0:0': 'sha256:17b691a31309f520b9fb2d1c1e6b6ea541df8e5a7fc7fd88bf2839c0e8859333',
  'post_compact:0:0': 'sha256:09470d56b8b3e7c97e5c1d11d7f1a36f76b87142a20a4a26904c15d70ec2967e',
  'user_prompt_submit:0:0':
    'sha256:412763f3628cbfeb92cedfdfd27a1657132ef39da6c7d52c7bce841dadc59e55',
  'subagent_start:0:0': 'sha256:6a1bf54ee104ae3788305d29e7cf36800d40cde735ab8bd11f62373e49ec33de',
  'stop:0:0': 'sha256:a2e8ba9ada44a63221d70a2f193ebd6ef0539bc2a4bbaddc8263c029315aa2f0',
  'stop:1:0': 'sha256:7d8f9ea61502f83eab02517bdde5b10ca5f531d65572488f6ab219ca86280775',
};

const USER_STOP = { hooks: [{ type: 'command', command: '/usr/local/bin/notify-done', timeout: 5 }] };

/** Our hooks.json, with the user's own Stop hook above ours when asked. */
function hooksJson(opts: { userStopFirst?: boolean } = {}): string {
  const base = opts.userStopFirst ? JSON.stringify({ hooks: { Stop: [USER_STOP] } }) : '';
  return mergeHooks(base, PATHS, 'darwin');
}

/** config.toml as `init` leaves it: our hooks stamped at their keys, nothing else. */
function stampedFor(json: string): string {
  return mergeHookTrust('', HOOKS_JSON, ourCodexHooks(json, HOOKS_JSON, 'darwin'));
}

describe("Codex's hook hash, recomputed", () => {
  it("matches Codex 0.163.0's own currentHash for every hook init writes", () => {
    const ours = ourCodexHooks(hooksJson(), HOOKS_JSON, 'darwin');
    expect(ours).toHaveLength(7);
    for (const hook of ours) {
      expect(hook.key).toBe(`${HOOKS_JSON}:${hook.position}`);
      expect(hook.currentHash).toBe(CODEX_0_163_0[hook.position]);
    }
  });

  it('declines a group with a matcher rather than guess how Codex rewrites it', () => {
    const handler = { type: 'command', command: `${DIR}/session-toolcontext.mjs`, timeout: 5 };
    expect(codexHookHash('PreToolUse', 'shell', handler)).toBeNull();
  });

  it('hashes the command Codex runs on Windows, not the one beside it', () => {
    const handler = {
      type: 'command',
      command: `${DIR}/session-context.mjs`,
      commandWindows: `${DIR}/session-context.exe`,
      timeout: 8,
    };
    const onWindows = codexHookHash('UserPromptSubmit', undefined, handler, 'win32');
    const onMac = codexHookHash('UserPromptSubmit', undefined, handler, 'darwin');
    expect(onWindows).not.toBe(onMac);
    expect(onWindows).toBe(
      codexHookHash('UserPromptSubmit', undefined, { ...handler, command: handler.commandWindows }, 'darwin')
    );
  });
});

describe('tallyHookTrust', () => {
  it('counts every hook trusted on a fresh install', () => {
    const json = hooksJson();
    expect(tallyHookTrust(stampedFor(json), json, HOOKS_JSON, 'darwin')).toEqual({
      hooks: 7,
      trusted: 7,
      changed: 0,
      untrusted: 0,
    });
  });

  it('sees our Stop hooks lose their trust when a user hook above them is deleted', () => {
    const before = hooksJson({ userStopFirst: true });
    const config = stampedFor(before);
    const after = hooksJson();
    // What Codex 0.163.0 listed: stop:0:0 untrusted, stop:1:0 modified.
    expect(tallyHookTrust(config, after, HOOKS_JSON, 'darwin')).toEqual({
      hooks: 7,
      trusted: 5,
      changed: 1,
      untrusted: 1,
    });
  });

  it('sees a hand-edited timeout as changed, the way Codex reports it modified', () => {
    const json = hooksJson();
    const config = stampedFor(json);
    const edited = JSON.parse(json) as {
      hooks: Record<string, { hooks: { timeout: number }[] }[]>;
    };
    edited.hooks.UserPromptSubmit![0]!.hooks[0]!.timeout = 9;
    expect(tallyHookTrust(config, JSON.stringify(edited), HOOKS_JSON, 'darwin')).toMatchObject({
      trusted: 6,
      changed: 1,
    });
  });

  it("does not count the user's own stamps as ours", () => {
    const json = hooksJson({ userStopFirst: true });
    const userStamp = `[hooks.state."${HOOKS_JSON}:stop:0:0"]\ntrusted_hash = "sha256:theirs"\n`;
    const config = `${userStamp}\n${stampedFor(json)}`;
    expect(tallyHookTrust(config, json, HOOKS_JSON, 'darwin')).toMatchObject({
      hooks: 7,
      trusted: 7,
    });
  });
});
