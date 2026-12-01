import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listCodexHooks, stampAndVerify, type CodexProbeHost } from '../providers/codex-trust.js';

const CLOSES_ITS_INPUT = [
  '#!/bin/sh',
  'exec 0<&-',
  `printf '%s\\n' '{"id":1,"result":{}}'`,
  'sleep 1',
  'exit 3',
].join('\n');

let root: string;
let host: CodexProbeHost;
let uncaught: unknown[];
const onUncaught = (err: unknown): void => {
  uncaught.push(err);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'harbor-probe-early-exit-'));
  const binary = join(root, 'codex');
  writeFileSync(binary, `${CLOSES_ITS_INPUT}\n`);
  chmodSync(binary, 0o755);
  host = { binary, env: { ...process.env }, client: { name: 'test', title: 'test', version: '0' } };
  uncaught = [];
  process.on('uncaughtException', onUncaught);
});

afterEach(() => {
  process.off('uncaughtException', onUncaught);
  rmSync(root, { recursive: true, force: true });
});

describe('a codex that stops reading its input', () => {
  it('fails the hook listing with the exit, and throws nothing past it', async () => {
    await expect(listCodexHooks({ cwd: root, home: root, host })).rejects.toThrow(
      'codex app-server exited early (code 3)'
    );
    expect(uncaught).toEqual([]);
  });

  it("leaves init's trust step a skip with that reason", async () => {
    const result = await stampAndVerify({ probeCwd: root, home: root, host });

    expect(result).toEqual({ verified: 0, skippedReason: 'codex app-server exited early (code 3)' });
    expect(uncaught).toEqual([]);
  });
});
