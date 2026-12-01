import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bundledCodexBinary, cliHost, stampAndVerify } from '../providers/codex-trust.js';

const FAKE_CODEX = `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const home = process.env.CODEX_HOME;
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (msg.id === 1) out({ id: 1, result: {} });
    if (msg.id !== 2) continue;
    let config = '';
    try { config = readFileSync(join(home, 'config.toml'), 'utf8'); } catch {}
    const hooks = JSON.parse(readFileSync(join(home, 'fake-hooks.json'), 'utf8')).map((h) => ({
      ...h,
      trustStatus: config.includes('[hooks.state."' + h.key + '"]\\ntrusted_hash = "' + h.currentHash + '"')
        ? 'trusted'
        : 'untrusted',
    }));
    out({ id: 2, result: { data: [{ hooks, warnings: [] }] } });
  }
});
`;

let home: string;

/** An Apple-silicon Mac whose apps live only in this test's own folder. */
const MAC = () => ({ platform: 'darwin' as const, arch: 'arm64' as const, appDirs: [join(home, 'Applications')] });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-bundled-codex-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** An extension's `codex`, executable unless told otherwise, written as the fake app-server. */
function extensionCodex(editor: string, folder: string, target: string, mode = 0o755): string {
  const dir = join(home, editor, 'extensions', folder, 'bin', target);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'codex');
  writeFileSync(path, FAKE_CODEX);
  chmodSync(path, mode);
  return path;
}

describe('bundledCodexBinary', () => {
  it("finds the `codex` OpenAI's extension ships under Cursor", async () => {
    const path = extensionCodex('.cursor', 'openai.chatgpt-26.908.40401-darwin-arm64', 'macos-aarch64');
    expect(await bundledCodexBinary(home, MAC())).toBe(path);
  });

  it('takes the newest install across the editors', async () => {
    const older = extensionCodex('.vscode', 'openai.chatgpt-26.800.1-darwin-arm64', 'macos-aarch64');
    const newer = extensionCodex('.cursor', 'openai.chatgpt-26.908.40401-darwin-arm64', 'macos-aarch64');
    utimesSync(older, new Date('2026-09-01'), new Date('2026-09-01'));
    utimesSync(newer, new Date('2026-10-01'), new Date('2026-10-01'));
    expect(await bundledCodexBinary(home, MAC())).toBe(newer);
  });

  it("prefers this CPU's folder over a newer one for the other CPU", async () => {
    const native = extensionCodex('.vscode', 'openai.chatgpt-26.908.1-darwin', 'macos-aarch64');
    const other = extensionCodex('.vscode', 'openai.chatgpt-26.908.1-darwin', 'macos-x86_64');
    utimesSync(native, new Date('2026-09-01'), new Date('2026-09-01'));
    utimesSync(other, new Date('2026-10-01'), new Date('2026-10-01'));
    expect(await bundledCodexBinary(home, MAC())).toBe(native);
  });

  it('skips a file that is not executable, and another extension that merely has a bin', async () => {
    extensionCodex('.vscode', 'openai.chatgpt-26.908.1-darwin-arm64', 'macos-aarch64', 0o644);
    extensionCodex('.vscode', 'someone.else-1.0.0', 'macos-aarch64');
    expect(await bundledCodexBinary(home, MAC())).toBeNull();
  });

  it("finds the `codex` the ChatGPT app ships on macOS", async () => {
    const dir = join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'codex'), FAKE_CODEX);
    chmodSync(join(dir, 'codex'), 0o755);
    expect(await bundledCodexBinary(home, MAC())).toBe(join(dir, 'codex'));
  });

  it('is null on a machine with no editor at all', async () => {
    expect(await bundledCodexBinary(home, MAC())).toBeNull();
  });
});

describe('the trust probe with no `codex` on PATH', () => {
  /** A PATH that has `node` (the fake's shebang needs it) and nothing else. */
  function nodeOnlyPath(): string {
    const bin = join(home, 'path-bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, 'node'));
    return bin;
  }

  /** Harbor's hook as Codex lists it from the user's own hooks.json. */
  function listOurHook(): void {
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, 'hooks.json'), '{}');
    const sourcePath = realpathSync(join(codexDir, 'hooks.json'));
    writeFileSync(
      join(codexDir, 'fake-hooks.json'),
      JSON.stringify([
        {
          key: `${sourcePath}:user_prompt_submit:0:0`,
          eventName: 'user_prompt_submit',
          command: '/home/u/.harbor/bin/session-context.mjs',
          sourcePath,
          enabled: true,
          currentHash: 'sha256:fixture',
        },
      ])
    );
  }

  it("trusts Harbor's hooks through the extension's `codex`", async () => {
    vi.stubEnv('PATH', nodeOnlyPath());
    vi.stubEnv('CODEX_HOME', '');
    listOurHook();
    extensionCodex('.vscode', 'openai.chatgpt-26.908.40401-darwin-arm64', 'macos-aarch64');

    const result = await stampAndVerify({ probeCwd: home, home });

    expect(result).toEqual({ verified: 1, skippedReason: null });
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toContain('trusted_hash = "sha256:fixture"');
  });

  it('still says why when there is no `codex` anywhere', async () => {
    vi.stubEnv('PATH', nodeOnlyPath());
    vi.stubEnv('CODEX_HOME', '');
    listOurHook();

    // This machine's own /Applications stays out of it: the ChatGPT app ships a `codex`.
    const host = await cliHost(home, { appDirs: [] });
    const result = await stampAndVerify({ probeCwd: home, home, host });

    expect(host.binary).toBe('codex');
    expect(result).toEqual({ verified: 0, skippedReason: 'no `codex` on PATH' });
  });
});
