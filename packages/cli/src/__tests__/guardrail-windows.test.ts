// The guardrail hooks on Windows: a blocked command spelled for PowerShell or cmd.exe, a
// file rule on a `C:\` path, Harbor's own files named through `%USERPROFILE%`, and the
// home read from `USERPROFILE` when `HOME` is unset. The platform is a seam
// (`withPlatform` in `_os-path.mjs`), so every Windows row runs on any machine; each table
// also holds POSIX rows, which must answer exactly as they did before Windows was read.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

type Platform = 'win32' | 'darwin' | 'linux';

interface Call {
  program: string;
  rawProgram: string;
  argv: string[];
  via: string;
}

interface Matcher {
  program: string;
  argv?: string[];
  flags?: string[];
  anyFlags?: string[];
}

interface FileRule {
  id: string;
  tool?: string;
  pathGlob: string[];
  notPathGlob?: string[];
}

interface SetupHit {
  path: string;
  kind: string;
}

interface OsPath {
  withPlatform: <T>(platform: Platform, run: () => T) => T;
  homeNow: () => string;
  isAbsolutePath: (path: unknown) => boolean;
  absoluteOn: (path: string, base: string) => string;
  expandHome: (word: string, home: string) => string;
  samePath: (a: string, b: string) => boolean;
  isInside: (child: string, root: string) => boolean;
}

interface Hooks {
  os: OsPath;
  resolve: (command: string, cwd: string) => Call[];
  matches: (matcher: Matcher, call: Call, command?: string) => boolean;
  shellSetupWrites: (command: string, cwd: string) => SetupHit[];
  shellReadPaths: (command: string, cwd: string) => string[];
  toolReadPaths: (toolName: string, input: Record<string, unknown>, cwd: string) => string[];
  absolutePath: (filePath: string, cwd: string) => string;
  fileMatches: (rule: FileRule, call: { tool: string; path: string; cwd: string }) => boolean;
  setupPathKind: (path: string) => string | null;
  harborSetupRefusal: (toolName: string, input: Record<string, unknown>, cwd: string) => { path: string; harm: string | null } | null;
  serverIdentity: (key: string, cwd: string) => string | null;
}

/** A hook module, loaded by name so the test reads the file the hook runs. */
const load = (name: string): Promise<unknown> => import(`../hooks/${name}.mjs`);

let home = '';
let hooks: Hooks;
const saved: Record<string, string | undefined> = {};
const ENV_NAMES = ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HARBOR_HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_CONFIG_DIR'];

/** The Windows person every Windows row runs as. */
const WIN_HOME = 'C:\\Users\\dev';
const WIN_REPO = 'C:\\Users\\dev\\repo';
/** Harbor's home folder name, spelled in parts so no command line here names it whole. */
const HB = ['.', 'harbor'].join('');

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'harbor-windows-guard-'));
  mkdirSync(join(home, HB, 'bin'), { recursive: true });
  mkdirSync(join(home, 'repo'), { recursive: true });
  for (const name of ENV_NAMES) saved[name] = process.env[name];
  for (const name of ENV_NAMES) delete process.env[name];
  process.env.HOME = home;
  // The hooks read HOME when they load, so they load after it is set.
  vi.resetModules();
  const os = (await load('_os-path')) as OsPath;
  const resolver = (await load('_resolve-command')) as Pick<Hooks, 'resolve'>;
  const guardrail = (await load('_guardrail')) as Pick<Hooks, 'matches'>;
  const action = (await load('_action-command')) as Pick<Hooks, 'shellSetupWrites' | 'shellReadPaths' | 'toolReadPaths'>;
  const file = (await load('_file-guardrail')) as Pick<Hooks, 'absolutePath' | 'fileMatches' | 'setupPathKind' | 'harborSetupRefusal'>;
  const mcp = (await load('_mcp-approved')) as Pick<Hooks, 'serverIdentity'>;
  hooks = {
    os,
    resolve: resolver.resolve,
    matches: guardrail.matches,
    shellSetupWrites: action.shellSetupWrites,
    shellReadPaths: action.shellReadPaths,
    toolReadPaths: action.toolReadPaths,
    absolutePath: file.absolutePath,
    fileMatches: file.fileMatches,
    setupPathKind: file.setupPathKind,
    harborSetupRefusal: file.harborSetupRefusal,
    serverIdentity: mcp.serverIdentity,
  };
});

afterEach(() => {
  for (const name of ENV_NAMES) delete process.env[name];
  process.env.HOME = home;
});

afterAll(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(home, { recursive: true, force: true });
});

/** Runs `run` on `platform`; on Windows as the person at `C:\Users\dev`. */
function on<T>(platform: Platform, run: () => T): T {
  if (platform === 'win32') process.env.HOME = WIN_HOME;
  try {
    return hooks.os.withPlatform(platform, run);
  } finally {
    process.env.HOME = home;
  }
}

/** The folder a row runs in: the scratch repo, or `C:\Users\dev\repo`. */
const repoOf = (platform: Platform): string => (platform === 'win32' ? WIN_REPO : join(home, 'repo'));

/** `[program, ...argv]` for each call, as a matcher reads it. */
const flat = (platform: Platform, command: string): string[] =>
  on(platform, () => hooks.resolve(command, repoOf(platform)).map((call) => [call.program, ...call.argv].join(' ')));

const FORCE_PUSH: Matcher = { program: 'git', argv: ['push'], anyFlags: ['--force', '-f'] };
const RM_RF: Matcher = { program: 'rm', flags: ['-r', '-f'] };

/** Whether any call of the command matches the matcher. */
const blocked = (platform: Platform, matcher: Matcher, command: string): boolean =>
  on(platform, () => hooks.resolve(command, repoOf(platform)).some((call) => hooks.matches(matcher, call, command)));

describe('a blocked command, in each shell an agent runs on Windows', () => {
  const encoded = Buffer.from('git push --force', 'utf16le').toString('base64');
  it.each<[Platform, Matcher, string, boolean]>([
    // POSIX, unchanged.
    ['darwin', FORCE_PUSH, 'git push --force', true],
    ['darwin', FORCE_PUSH, 'git push origin main', false],
    ['darwin', RM_RF, 'rm -rf node_modules', true],
    ['darwin', RM_RF, 'rm -r node_modules', false],
    ['linux', RM_RF, 'bash -c "rm -rf build"', true],
    // A Windows-only spelling on POSIX stays as typed: `rd /s` is a folder named `/s` there.
    ['darwin', RM_RF, 'rd /s /q build', false],
    ['darwin', FORCE_PUSH, 'git.exe push -f', false],
    // `pwsh` runs on macOS and Linux too, and reads its line the PowerShell way.
    ['darwin', RM_RF, 'pwsh -c "Remove-Item -Recurse -Force build"', true],
    // Windows: Git Bash (Claude Code), PowerShell (Codex, Copilot, Gemini CLI, Cursor), cmd.exe.
    ['win32', FORCE_PUSH, 'git push --force', true],
    ['win32', FORCE_PUSH, 'git.exe push -f', true],
    ['win32', FORCE_PUSH, 'GIT.EXE push --force', true],
    ['win32', FORCE_PUSH, "& 'git.exe' push -f", true],
    ['win32', FORCE_PUSH, '& "C:\\Program Files\\Git\\cmd\\git.exe" push --force', true],
    ['win32', FORCE_PUSH, 'C:\\Program` Files\\Git\\cmd\\git.exe push --force', true],
    ['win32', FORCE_PUSH, 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "git push --force"', true],
    ['win32', FORCE_PUSH, `pwsh -EncodedCommand ${encoded}`, true],
    ['win32', FORCE_PUSH, 'cmd /c "git push -f"', true],
    ['win32', FORCE_PUSH, 'git push origin main', false],
    ['win32', RM_RF, 'Remove-Item -Recurse -Force build', true],
    ['win32', RM_RF, 'Remove-Item build -Recurse -Force', true],
    ['win32', RM_RF, 'Remove-Item -Path build -Recurse -Force -Confirm:$false', true],
    ['win32', RM_RF, 'remove-item -r -fo build', true],
    ['win32', RM_RF, 'rm -r -fo build', true],
    ['win32', RM_RF, 'ri -Recurse -Force build', true],
    ['win32', RM_RF, 'rd /s /q build', true],
    ['win32', RM_RF, 'rmdir /S /Q build', true],
    ['win32', RM_RF, 'del /s /q *.log', true],
    ['win32', RM_RF, 'cmd.exe /c "rd /s /q build"', true],
    // PowerShell's eval runs its string as a command line.
    ['win32', FORCE_PUSH, "iex 'git push --force'", true],
    ['win32', FORCE_PUSH, 'Invoke-Expression "git push -f"', true],
    ['win32', FORCE_PUSH, "INVOKE-EXPRESSION -Command 'git push --force'", true],
    ['win32', FORCE_PUSH, "powershell -c \"iex 'git push --force'\"", true],
    ['win32', RM_RF, "iex 'Remove-Item -Recurse -Force build'", true],
    ['win32', RM_RF, "Invoke-Expression -c 'rd /s /q build'", true],
    ['win32', FORCE_PUSH, "iex 'git push origin main'", false],
    ['win32', RM_RF, 'rm -rf node_modules', true],
    ['win32', RM_RF, 'Remove-Item build', false],
    ['win32', RM_RF, 'rd build', false],
  ])('%s %o: %s', (platform, matcher, command, expected) => {
    expect(blocked(platform, matcher, command)).toBe(expected);
  });

  it('reads each call once when both readings find it', () => {
    expect(flat('win32', 'rm -rf node_modules')).toEqual(['rm -rf node_modules']);
    expect(flat('win32', 'git push --force && git push --force')).toEqual(['git push --force', 'git push --force']);
    expect(flat('win32', 'rm -r -fo build')).toEqual(['rm -r -f build']);
  });

  it('keeps the typed PowerShell name beside its rm reading', () => {
    expect(flat('win32', 'Remove-Item -Recurse -Force build')).toEqual(['remove-item -Recurse -Force build', 'rm -r -f build']);
  });

  it('answers on POSIX exactly as before', () => {
    expect(flat('darwin', '/usr/bin/git push --force')).toEqual(['git push --force']);
    expect(flat('darwin', 'C:\\tools\\git.exe push')).toEqual(['C:toolsgit.exe push']);
    expect(flat('linux', 'cd sub && rm -rf x')).toEqual(['cd sub', 'rm -rf x']);
  });

  it("reads Copilot CLI's Windows shell tool as the shell", async () => {
    const transcript = (await load('_transcript')) as { COPILOT_TOOL_NAMES: Record<string, string> };
    expect(transcript.COPILOT_TOOL_NAMES.powershell).toBe('Bash');
  });

  it('follows a cd to another drive', () => {
    const calls = on('win32', () => hooks.resolve('cd /d D:\\work && npm --prefix sub run x', WIN_REPO));
    expect(calls.map((call) => call.program)).toEqual(['cd', 'npm']);
  });
});

describe("Harbor's setup, written from a Windows shell", () => {
  const writes = (platform: Platform, command: string): SetupHit[] =>
    on(platform, () => hooks.shellSetupWrites(command, repoOf(platform)));

  it.each<[string, string, string]>([
    [`Remove-Item -Recurse -Force $env:USERPROFILE\\${HB}`, `C:\\Users\\dev\\${HB}`, 'harbor'],
    [`Remove-Item -Recurse -Force \${env:USERPROFILE}\\${HB}`, `C:\\Users\\dev\\${HB}`, 'harbor'],
    [`Remove-Item C:\\Users\\DEV\\.Harbor\\guardrails.json`, 'C:\\Users\\DEV\\.Harbor\\guardrails.json', 'harbor'],
    [`rd /s /q ~\\${HB}`, `C:\\Users\\dev\\${HB}`, 'harbor'],
    [`rd /s /q %USERPROFILE%\\${HB}`, `C:\\Users\\dev\\${HB}`, 'harbor'],
    [`rm -rf /c/Users/dev/${HB}`, `C:\\Users\\dev\\${HB}`, 'harbor'],
    [`echo x > C:\\Users\\dev\\${HB}\\x.json`, `C:\\Users\\dev\\${HB}\\x.json`, 'harbor'],
    [`powershell -Command "Remove-Item -Recurse $HOME\\${HB}"`, `C:\\Users\\dev\\${HB}`, 'harbor'],
    ['del %USERPROFILE%\\.claude\\settings.json', 'C:\\Users\\dev\\.claude\\settings.json', 'agent-config'],
    ['Set-Content -Path C:\\Users\\dev\\.codex\\hooks.json -Value x', 'C:\\Users\\dev\\.codex\\hooks.json', 'agent-config'],
    ['Remove-Item $env:USERPROFILE\\.cursor\\hooks.json', 'C:\\Users\\dev\\.cursor\\hooks.json', 'agent-config'],
    ['Remove-Item $env:USERPROFILE\\.copilot\\hooks\\harbor.json', 'C:\\Users\\dev\\.copilot\\hooks\\harbor.json', 'agent-config'],
    ['Remove-Item $env:USERPROFILE\\.gemini\\settings.json', 'C:\\Users\\dev\\.gemini\\settings.json', 'agent-config'],
    ['Remove-Item $env:USERPROFILE\\.claude\\settings.local.json', 'C:\\Users\\dev\\.claude\\settings.local.json', 'agent-config'],
  ])('win32: %s', (command, path, kind) => {
    expect(writes('win32', command)).toEqual([{ path, kind }]);
  });

  it.each([
    `type C:\\Users\\dev\\${HB}\\config.json`,
    'Get-Content $env:USERPROFILE\\.claude\\settings.json',
    `dir $env:USERPROFILE\\${HB}`,
    `Test-Path ~\\${HB}`,
    'git status',
    'Remove-Item -Recurse -Force build',
  ])('win32, no write of the setup: %s', (command) => {
    expect(writes('win32', command)).toEqual([]);
  });

  it('POSIX: unchanged', () => {
    // The home and, on macOS, its real path under `/private`: each place is named.
    const kinds = (command: string): string[] => [...new Set(writes('darwin', command).map((hit) => hit.kind))];
    expect(kinds(`rm -rf ~/${HB}`)).toEqual(['harbor']);
    expect(writes('darwin', `cat ~/${HB}/config.json`)).toEqual([]);
    // A PowerShell name is no command of its own on POSIX: any word naming the home counts.
    expect(kinds(`Remove-Item -Recurse ~/${HB}`)).toEqual(['harbor']);
    expect(kinds(`type ~/${HB}/config.json`)).toEqual(['harbor']);
  });
});

describe('reads of a secret from a Windows shell', () => {
  const reads = (command: string): string[] => on('win32', () => hooks.shellReadPaths(command, WIN_REPO));

  it.each<[string, string[]]>([
    ['type .env', ['C:\\Users\\dev\\repo\\.env']],
    ['Get-Content C:\\Users\\dev\\repo\\.env', ['C:\\Users\\dev\\repo\\.env']],
    ['gc .\\.env', ['C:\\Users\\dev\\repo\\.env']],
    ['cat .env', ['C:\\Users\\dev\\repo\\.env']],
    ['Copy-Item .env C:\\tmp\\x', ['C:\\Users\\dev\\repo\\.env']],
    ['copy C:\\Users\\dev\\repo\\.env C:\\tmp\\x', ['C:\\Users\\dev\\repo\\.env']],
    ['copy .env.example .env', ['C:\\Users\\dev\\repo\\.env.example']],
    ['Get-Content $env:USERPROFILE\\.aws\\credentials', ['C:\\Users\\dev\\.aws\\credentials']],
  ])('%s', (command, expected) => {
    expect(reads(command)).toEqual(expected);
  });

  it("names the Read tool's file the Windows way", () => {
    expect(on('win32', () => hooks.toolReadPaths('Read', { file_path: '.\\.env' }, WIN_REPO))).toEqual(['C:\\Users\\dev\\repo\\.env']);
    expect(on('darwin', () => hooks.toolReadPaths('Read', { file_path: './.env' }, '/r'))).toEqual(['/r/.env']);
  });
});

describe('a file rule on a Windows path', () => {
  const READ_DOTENV: FileRule = { id: 'read-dotenv', tool: 'Read', pathGlob: ['**/.env', '**/.env.*'], notPathGlob: ['**/.env.example'] };
  const MIGRATION: FileRule = { id: 'edit-applied-migration', tool: 'Edit', pathGlob: ['**/migrations/*/migration.sql'] };
  const ANCHORED: FileRule = { id: 'secrets', pathGlob: ['C:/Users/dev/secrets/**'] };
  const ANCHORED_BACKSLASH: FileRule = { id: 'secrets', pathGlob: ['C:\\Users\\dev\\secrets\\**'] };

  it.each<[Platform, FileRule, string, string, boolean]>([
    ['darwin', READ_DOTENV, 'Read', '/r/.env', true],
    ['darwin', READ_DOTENV, 'Read', '/r/.ENV', false],
    ['darwin', READ_DOTENV, 'Read', '/r/.env.example', false],
    ['darwin', MIGRATION, 'Edit', '/r/prisma/migrations/1_init/migration.sql', true],
    ['win32', READ_DOTENV, 'Read', 'C:\\Users\\dev\\repo\\.env', true],
    ['win32', READ_DOTENV, 'Read', 'C:\\Users\\dev\\repo\\.ENV', true],
    ['win32', READ_DOTENV, 'Read', 'c:/users/dev/repo/.env.prod', true],
    ['win32', READ_DOTENV, 'Read', 'C:\\Users\\dev\\repo\\.env.example', false],
    ['win32', READ_DOTENV, 'Read', '\\\\server\\share\\app\\.env', true],
    ['win32', READ_DOTENV, 'Read', '.env', true],
    ['win32', MIGRATION, 'Edit', 'C:\\r\\prisma\\migrations\\1_init\\migration.sql', true],
    ['win32', ANCHORED, 'Write', 'C:\\Users\\dev\\secrets\\prod.json', true],
    ['win32', ANCHORED_BACKSLASH, 'Write', 'c:\\users\\dev\\SECRETS\\prod.json', true],
    ['win32', ANCHORED, 'Write', 'D:\\Users\\dev\\secrets\\prod.json', false],
  ])('%s %s %s %s', (platform, rule, tool, path, expected) => {
    const matched = on(platform, () => {
      const cwd = platform === 'win32' ? WIN_REPO : '/r';
      return hooks.fileMatches(rule, { tool, path: hooks.absolutePath(path, cwd), cwd });
    });
    expect(matched).toBe(expected);
  });
});

describe("which part of Harbor's setup a path is", () => {
  it.each<[string, string | null]>([
    [`C:\\Users\\dev\\${HB}`, 'harbor'],
    [`C:\\Users\\Dev\\.HARBOR\\guardrails.json`, 'harbor'],
    [`c:/users/dev/${HB}/bin/session-context.mjs`, 'harbor'],
    ['C:\\Users\\dev', 'harbor-parent'],
    ['C:\\Users', 'harbor-parent'],
    ['C:\\Users\\dev\\.claude\\settings.json', 'agent-config'],
    ['C:\\Users\\dev\\.CLAUDE\\Settings.json', 'agent-config'],
    ['C:\\Users\\dev\\.codex\\config.toml', 'agent-config'],
    ['C:\\Users\\dev\\.codex\\hooks.json', 'agent-config'],
    ['C:\\Users\\dev\\.cursor\\hooks.json', 'agent-config'],
    ['C:\\Users\\dev\\.copilot\\hooks\\harbor.json', 'agent-config'],
    ['C:\\Users\\dev\\.gemini\\settings.json', 'agent-config'],
    ['C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\settings.json', 'agent-config'],
    ['C:\\Users\\dev\\repo\\src\\x.ts', null],
    ['D:\\other\\.harbor-notes', null],
  ])('win32: %s', (path, kind) => {
    expect(on('win32', () => hooks.setupPathKind(path))).toBe(kind);
  });

  it('POSIX: unchanged', () => {
    expect(on('darwin', () => hooks.setupPathKind(join(home, HB, 'x')))).toBe('harbor');
    expect(on('darwin', () => hooks.setupPathKind(home))).toBe('harbor-parent');
    expect(on('darwin', () => hooks.setupPathKind(join(home, '.claude', 'settings.json')))).toBe('agent-config');
    expect(on('darwin', () => hooks.setupPathKind(join(home, '.CLAUDE', 'settings.json')))).toBeNull();
    expect(on('darwin', () => hooks.setupPathKind(join(home, 'repo', 'x.ts')))).toBeNull();
  });

  it("refuses a file tool's write into Harbor's home however the path is spelled", () => {
    const refusal = (filePath: string): { path: string; harm: string | null } | null =>
      on('win32', () => hooks.harborSetupRefusal('Write', { file_path: filePath, content: '{}' }, WIN_REPO));
    expect(refusal(`C:\\Users\\dev\\${HB}\\guardrails.json`)).toEqual({ path: `C:\\Users\\dev\\${HB}\\guardrails.json`, harm: null });
    expect(refusal(`..\\${HB}\\guardrails.json`)).toEqual({ path: `C:\\Users\\dev\\${HB}\\guardrails.json`, harm: null });
    expect(refusal(`/c/Users/dev/${HB}/x`)).toEqual({ path: `C:\\Users\\dev\\${HB}\\x`, harm: null });
    expect(refusal('C:\\Users\\dev\\repo\\notes.md')).toBeNull();
  });
});

describe('paths the Windows way', () => {
  it.each<[Platform, string, string, string]>([
    ['darwin', 'a/b', '/repo', '/repo/a/b'],
    ['darwin', '/abs', '/repo', '/abs'],
    ['darwin', '../x', '/repo/', '/repo/../x'],
    ['win32', 'a\\b', 'C:\\repo', 'C:\\repo\\a\\b'],
    ['win32', 'a/b', 'C:\\repo', 'C:\\repo\\a\\b'],
    ['win32', '..\\x', 'C:\\repo', 'C:\\x'],
    ['win32', 'D:\\x', 'C:\\repo', 'D:\\x'],
    ['win32', 'C:/x/y', 'C:\\repo', 'C:\\x\\y'],
    ['win32', '\\\\server\\share\\x', 'C:\\repo', '\\\\server\\share\\x'],
    ['win32', '/c/Users/dev/x', 'C:\\repo', 'C:\\Users\\dev\\x'],
    ['win32', '\\x', 'D:\\repo', 'D:\\x'],
    ['win32', '~\\x', 'C:\\repo', 'C:\\Users\\dev\\x'],
    ['win32', '%USERPROFILE%\\x', 'C:\\repo', 'C:\\Users\\dev\\x'],
    ['win32', '$env:USERPROFILE\\x', 'C:\\repo', 'C:\\Users\\dev\\x'],
  ])('%s: %s from %s', (platform, path, base, expected) => {
    expect(on(platform, () => hooks.absolutePath(path, base))).toBe(expected);
  });

  it.each<[Platform, string, string, boolean, boolean]>([
    ['darwin', '/a/b', '/a', false, true],
    ['darwin', '/A/b', '/a', false, false],
    ['darwin', '/a', '/a', true, false],
    ['win32', 'C:\\A\\b', 'c:/a', false, true],
    ['win32', 'C:\\a', 'c:\\A\\', true, false],
    ['win32', 'C:\\ab', 'C:\\a', false, false],
    ['win32', 'C:\\a', 'C:\\', false, true],
    ['win32', '\\\\srv\\share\\x', '\\\\SRV\\share', false, true],
  ])('%s: %s against %s', (platform, child, root, same, inside) => {
    expect(on(platform, () => hooks.os.samePath(child, root))).toBe(same);
    expect(on(platform, () => hooks.os.isInside(child, root))).toBe(inside);
  });

  it('reads the home from USERPROFILE when HOME is unset on Windows', () => {
    delete process.env.HOME;
    process.env.USERPROFILE = 'C:\\Users\\pat';
    expect(hooks.os.withPlatform('win32', () => hooks.os.homeNow())).toBe('C:\\Users\\pat');
    delete process.env.USERPROFILE;
    process.env.HOMEDRIVE = 'D:';
    process.env.HOMEPATH = '\\Users\\pat';
    expect(hooks.os.withPlatform('win32', () => hooks.os.homeNow())).toBe('D:\\Users\\pat');
    process.env.HOME = '/c/Users/pat';
    expect(hooks.os.withPlatform('win32', () => hooks.os.homeNow())).toBe('C:\\Users\\pat');
    // Elsewhere only HOME counts, as before.
    delete process.env.HOME;
    process.env.USERPROFILE = 'C:\\Users\\pat';
    expect(hooks.os.withPlatform('darwin', () => hooks.os.homeNow())).toBe('');
  });

  it('names an MCP server on Windows with no HOME set, instead of failing open', () => {
    delete process.env.HOME;
    process.env.USERPROFILE = join(home, 'no-such-profile');
    expect(hooks.os.withPlatform('win32', () => hooks.serverIdentity('stranger', 'C:\\Users\\dev\\repo'))).toBe('stranger (no config)');
    delete process.env.USERPROFILE;
    expect(hooks.os.withPlatform('darwin', () => hooks.serverIdentity('stranger2', '/r'))).toBeNull();
  });
});
