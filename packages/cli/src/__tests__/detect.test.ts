import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { vscodeUserDirs } from '../providers/copilot.js';
import { detectAgents, selectAgents } from '../providers/detect.js';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-detect-'));
  // No PATH, so no binary can be found, so the directory signal is the only one
  // in play and each case says exactly what it means.
  vi.stubEnv('PATH', join(home, 'no-bins-here'));
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  // Gemini and OpenCode move their folders by these; one set on this machine must not leak in.
  vi.stubEnv('GEMINI_CLI_HOME', '');
  vi.stubEnv('XDG_CONFIG_HOME', '');
  vi.stubEnv('OPENCODE_CONFIG_DIR', '');
});

const NONE = {
  claude: false,
  codex: false,
  cursor: false,
  copilot: false,
  gemini: false,
  opencode: false,
  antigravity: false,
};

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('detectAgents', () => {
  it('finds neither on a bare machine', async () => {
    expect(await detectAgents(home)).toEqual(NONE);
  });

  it('finds an agent by its config directory alone', async () => {
    await mkdir(join(home, '.codex'), { recursive: true });
    expect(await detectAgents(home)).toEqual({ ...NONE, codex: true });
  });

  // `~/.gemini` alone is not Gemini: other Google tools create it. Its first-run files are.
  it('finds Gemini CLI by its first-run file, not by a bare ~/.gemini', async () => {
    await mkdir(join(home, '.gemini'), { recursive: true });
    expect((await detectAgents(home)).gemini).toBe(false);
    await writeFile(join(home, '.gemini', 'installation_id'), 'x');
    expect((await detectAgents(home)).gemini).toBe(true);
  });

  it('finds Gemini CLI under GEMINI_CLI_HOME', async () => {
    const moved = join(home, 'elsewhere');
    await mkdir(join(moved, '.gemini'), { recursive: true });
    await writeFile(join(moved, '.gemini', 'settings.json'), '{}');
    vi.stubEnv('GEMINI_CLI_HOME', moved);
    expect((await detectAgents(home)).gemini).toBe(true);
  });

  // Antigravity CLI shares `~/.gemini` with Gemini CLI, so neither may be read off the other.
  it('finds Antigravity CLI by its own folder under ~/.gemini, and not Gemini CLI with it', async () => {
    await mkdir(join(home, '.gemini'), { recursive: true });
    expect((await detectAgents(home)).antigravity).toBe(false);
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    expect(await detectAgents(home)).toEqual({ ...NONE, antigravity: true });
  });

  it('finds Antigravity CLI by `agy` on PATH alone', async () => {
    const bins = join(home, 'bins');
    await mkdir(bins, { recursive: true });
    await writeFile(join(bins, process.platform === 'win32' ? 'agy.exe' : 'agy'), '', { mode: 0o755 });
    vi.stubEnv('PATH', bins);
    expect((await detectAgents(home)).antigravity).toBe(true);
  });

  it('finds OpenCode by its config folder or its installer binary', async () => {
    await mkdir(join(home, '.opencode', 'bin'), { recursive: true });
    await writeFile(join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode'), '');
    expect((await detectAgents(home)).opencode).toBe(true);
  });

  // The binary alone is enough on purpose: a user who has JUST installed the
  // agent has the binary and no directory yet, and that user is precisely the
  // day-one case this item exists for.
  it('finds an agent by its binary alone', async () => {
    const bin = join(home, 'bin');
    await mkdir(bin, { recursive: true });
    const { writeFile, chmod } = await import('node:fs/promises');
    await writeFile(join(bin, 'codex'), '#!/bin/sh\n');
    await chmod(join(bin, 'codex'), 0o755);
    vi.stubEnv('PATH', bin);
    expect((await detectAgents(home)).codex).toBe(true);
  });

  // A file that is not executable is not an installed agent. Without the X_OK
  // check, a stray `codex` note in a PATH directory reads as an install.
  it('does not count a non-executable file of the right name', async () => {
    const bin = join(home, 'bin');
    await mkdir(bin, { recursive: true });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(bin, 'codex'), 'notes', { mode: 0o644 });
    vi.stubEnv('PATH', bin);
    expect((await detectAgents(home)).codex).toBe(false);
  });

  it('honours CODEX_HOME when looking for the Codex directory', async () => {
    const elsewhere = join(home, 'relocated');
    await mkdir(elsewhere, { recursive: true });
    vi.stubEnv('CODEX_HOME', elsewhere);
    expect((await detectAgents(home)).codex).toBe(true);
  });

  it('finds Cursor by `~/.cursor` alone', async () => {
    await mkdir(join(home, '.cursor'), { recursive: true });
    expect((await detectAgents(home)).cursor).toBe(true);
  });

  it.each(['cursor', 'cursor-agent'])('finds Cursor by `%s` on PATH', async (name) => {
    const bin = join(home, 'bin');
    await mkdir(bin, { recursive: true });
    const { writeFile, chmod } = await import('node:fs/promises');
    await writeFile(join(bin, name), '#!/bin/sh\n');
    await chmod(join(bin, name), 0o755);
    vi.stubEnv('PATH', bin);
    expect((await detectAgents(home)).cursor).toBe(true);
  });

  it('does NOT honour CURSOR_CONFIG_DIR, because Cursor does not for these files', async () => {
    const elsewhere = join(home, 'relocated-cursor');
    await mkdir(elsewhere, { recursive: true });
    vi.stubEnv('CURSOR_CONFIG_DIR', elsewhere);
    expect((await detectAgents(home)).cursor).toBe(false);
  });
});

describe('detectAgents on a Copilot CLI machine', () => {
  it('does not take a bare `~/.copilot` (a skills folder) for Copilot', async () => {
    await mkdir(join(home, '.copilot', 'skills'), { recursive: true });
    expect((await detectAgents(home)).copilot).toBe(false);
  });

  it('finds Copilot by the config.json its first launch writes', async () => {
    const { writeFile } = await import('node:fs/promises');
    await mkdir(join(home, '.copilot'), { recursive: true });
    await writeFile(join(home, '.copilot', 'config.json'), '{}\n');
    expect((await detectAgents(home)).copilot).toBe(true);
  });

  it('honours COPILOT_HOME, because Copilot does', async () => {
    const { writeFile } = await import('node:fs/promises');
    const elsewhere = join(home, 'relocated-copilot');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, 'config.json'), '{}\n');
    vi.stubEnv('COPILOT_HOME', elsewhere);
    expect((await detectAgents(home)).copilot).toBe(true);
  });

  it('finds Copilot by `copilot` on PATH', async () => {
    const bin = join(home, 'bin');
    await mkdir(bin, { recursive: true });
    const { writeFile, chmod } = await import('node:fs/promises');
    await writeFile(join(bin, 'copilot'), '#!/bin/sh\n');
    await chmod(join(bin, 'copilot'), 0o755);
    vi.stubEnv('PATH', bin);
    expect((await detectAgents(home)).copilot).toBe(true);
  });
});

describe('detectAgents on a VS Code agent-mode machine', () => {
  beforeEach(() => {
    vi.stubEnv('XDG_CONFIG_HOME', '');
    vi.stubEnv('APPDATA', '');
  });

  it('finds Copilot by a transcript VS Code\'s agent mode wrote', async () => {
    const user = vscodeUserDirs(home)[0]!;
    await mkdir(join(user, 'workspaceStorage', 'a1', 'GitHub.copilot-chat', 'transcripts'), { recursive: true });
    expect((await detectAgents(home)).copilot).toBe(true);
  });

  it('finds it in VS Code Insiders too', async () => {
    const insiders = vscodeUserDirs(home)[1]!;
    expect(insiders).toContain('Code - Insiders');
    await mkdir(join(insiders, 'workspaceStorage', 'b2', 'GitHub.copilot-chat', 'transcripts'), { recursive: true });
    expect((await detectAgents(home)).copilot).toBe(true);
  });

  it('does not take VS Code, or Copilot Chat having started, for Copilot', async () => {
    const user = vscodeUserDirs(home)[0]!;
    await mkdir(join(user, 'workspaceStorage', 'a1', 'GitHub.copilot-chat', 'chat-session-resources'), { recursive: true });
    await mkdir(join(user, 'globalStorage', 'github.copilot-chat'), { recursive: true });
    await mkdir(join(home, '.copilot', 'ide'), { recursive: true });
    expect((await detectAgents(home)).copilot).toBe(false);
  });
});

describe('selectAgents: flags are absolute, detection is the default', () => {
  const none = NONE;

  it('configures Cursor when it is detected', () => {
    expect(selectAgents({ ...none, cursor: true }).agents).toEqual(['cursor']);
  });

  it('--cursor adds it even when it is not installed yet', () => {
    expect(selectAgents(none, { cursor: true }).agents).toEqual(['cursor']);
  });

  it('--no-cursor removes it even when it IS installed', () => {
    const selection = selectAgents({ ...none, claude: true, cursor: true }, { cursor: false });
    expect(selection.agents).toEqual(['claude']);
  });

  it('orders all seven the same way `readActiveCredential` does', () => {
    const all = { claude: true, codex: true, cursor: true, copilot: true, gemini: true, opencode: true, antigravity: true };
    expect(selectAgents(all).agents).toEqual(['claude', 'codex', 'cursor', 'copilot', 'gemini', 'opencode', 'antigravity']);
  });

  it('configures Gemini CLI and OpenCode when detected, and their flags win', () => {
    expect(selectAgents({ ...none, gemini: true }).agents).toEqual(['gemini']);
    expect(selectAgents({ ...none, claude: true, gemini: true }, { gemini: false }).agents).toEqual(['claude']);
    expect(selectAgents(none, { opencode: true }).agents).toEqual(['opencode']);
  });

  it('configures Antigravity CLI when detected, and --antigravity / --no-antigravity win', () => {
    expect(selectAgents({ ...none, antigravity: true }).agents).toEqual(['antigravity']);
    expect(selectAgents({ ...none, claude: true, antigravity: true }, { antigravity: false }).agents).toEqual(['claude']);
    expect(selectAgents(none, { antigravity: true }).agents).toEqual(['antigravity']);
  });

  it('configures Copilot when it is detected, and --no-copilot removes it', () => {
    expect(selectAgents({ ...none, copilot: true }).agents).toEqual(['copilot']);
    expect(selectAgents({ ...none, claude: true, copilot: true }, { copilot: false }).agents).toEqual([
      'claude',
    ]);
    expect(selectAgents(none, { copilot: true }).agents).toEqual(['copilot']);
  });

  // The fallback is what keeps `init` from being a no-op that reports success.
  it('still falls back to Claude when nothing at all is found', () => {
    expect(selectAgents(none)).toEqual({ agents: ['claude'], fellBack: true });
  });
});

describe('selectAgents', () => {
  it('configures exactly what is present', () => {
    expect(selectAgents({ ...NONE, claude: true, codex: true }).agents).toEqual(['claude', 'codex']);
    expect(selectAgents({ ...NONE, claude: true }).agents).toEqual(['claude']);
    expect(selectAgents({ ...NONE, codex: true }).agents).toEqual(['codex']);
  });

  it('falls back to Claude, and flags it, when nothing is found', () => {
    const selection = selectAgents(NONE);
    expect(selection.agents).toEqual(['claude']);
    expect(selection.fellBack).toBe(true);
  });

  it('does not flag a fallback when detection actually found something', () => {
    expect(selectAgents({ ...NONE, claude: true }).fellBack).toBe(false);
    expect(selectAgents({ ...NONE, codex: true }).fellBack).toBe(false);
  });

  it('lets --codex force an agent detection did not find', () => {
    const selection = selectAgents({ ...NONE, claude: true }, { codex: true });
    expect(selection.agents).toEqual(['claude', 'codex']);
    expect(selection.fellBack).toBe(false);
  });

  it('lets --no-codex skip an agent detection did find', () => {
    expect(
      selectAgents({ ...NONE, claude: true, codex: true }, { codex: false }).agents
    ).toEqual(['claude']);
  });

  // `--no-codex` on a Codex-only machine still has to leave a known state.
  it('falls back rather than writing nothing when --no-codex empties the set', () => {
    const selection = selectAgents({ ...NONE, codex: true }, { codex: false });
    expect(selection.agents).toEqual(['claude']);
    expect(selection.fellBack).toBe(true);
  });
});
