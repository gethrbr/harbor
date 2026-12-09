// macOS, Windows and Linux, each tested on any of them: every function here
// takes the platform, the environment and `exists` as arguments.

import { readFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cliInvocation, isAbsolutePath, launchFileCandidates, scannedPaths, windowsHarbor } from '../harbor-cli.js';
import { findEditors, lastResort, openInEditor, type EditorPlace } from '../open-path.js';
import { trayIconFile } from '../platform.js';

const on =
  (...files: string[]) =>
  (path: string): boolean =>
    files.includes(path);

const WIN_HOME = 'C:\\Users\\me';
const NPM = 'C:\\Users\\me\\AppData\\Roaming\\npm';
const WIN_ENV = { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' };

describe('a full path, on every system', () => {
  it('takes POSIX and Windows full paths, and nothing relative', () => {
    for (const path of ['/Users/me/repo/CLAUDE.md', 'C:\\Users\\me\\repo\\CLAUDE.md', 'D:/code/AGENTS.md', '\\\\server\\share\\repo']) {
      expect(isAbsolutePath(path)).toBe(true);
    }
    for (const path of ['CLAUDE.md', 'repo\\CLAUDE.md', './x', '']) expect(isAbsolutePath(path)).toBe(false);
  });

  it('keeps the files and projects a Windows scan lists', () => {
    const snapshot = {
      items: [{ source: { path: 'C:\\Users\\me\\shop\\CLAUDE.md' }, loadedBy: ['claude'] }],
      files: [{ path: 'C:\\Users\\me\\shop\\AGENTS.md' }, { path: 'relative.md' }],
      repos: [{ id: 'shop', name: 'shop', path: 'C:\\Users\\me\\shop' }],
    };
    expect(scannedPaths(JSON.stringify(snapshot))).toEqual({
      files: ['C:\\Users\\me\\shop\\CLAUDE.md', 'C:\\Users\\me\\shop\\AGENTS.md'],
      makeable: [],
      repos: ['C:\\Users\\me\\shop'],
      projects: [{ id: 'shop', name: 'shop', path: 'C:\\Users\\me\\shop' }],
      agents: { claude: 1 },
    });
  });
});

describe('where launch.json is', () => {
  it('looks beside the Harbor folder on Windows, before the default', () => {
    const candidates = launchFileCandidates('C:\\Users\\me\\.harbor\\app\\Harbor\\Harbor.exe', undefined);
    expect(candidates[0]).toBe('C:\\Users\\me\\.harbor\\app\\launch.json');
    expect(candidates).toHaveLength(2);
  });

  it('looks beside the .app on macOS and beside the AppImage on Linux', () => {
    expect(launchFileCandidates('/Users/me/.harbor/app/Harbor.app/Contents/MacOS/Harbor', undefined)[0]).toBe(
      join('/Users/me/.harbor/app', 'launch.json')
    );
    expect(launchFileCandidates('/tmp/.mount_x/harbor', '/home/me/.harbor/app/Harbor.AppImage')[0]).toBe(
      join('/home/me/.harbor/app', 'launch.json')
    );
  });

  it('does not take electron.exe from a dev run for the installed app', () => {
    expect(launchFileCandidates('C:\\code\\node_modules\\electron\\dist\\electron.exe', undefined)).toHaveLength(1);
  });
});

describe('running harbor on Windows with no launch file, with no shell', () => {
  const shim = win32.join(NPM, 'harbor.cmd');
  const target = win32.join(NPM, 'node_modules', 'harborloop', 'bin', 'harbor.mjs');
  const node = 'C:\\Program Files\\nodejs\\node.exe';

  it("runs npm's shim target with the node on the path, never harbor.cmd", () => {
    expect(windowsHarbor([NPM, 'C:\\Program Files\\nodejs'], on(shim, target, node))).toEqual({ command: node, prefix: [target] });
  });

  it('prefers the node beside the shim, as the shim itself does', () => {
    const beside = win32.join(NPM, 'node.exe');
    expect(windowsHarbor([NPM, 'C:\\Program Files\\nodejs'], on(shim, target, node, beside))).toEqual({ command: beside, prefix: [target] });
  });

  it('runs a harbor.exe on the path as it is', () => {
    const exe = 'C:\\tools\\harbor.exe';
    expect(windowsHarbor(['C:\\tools', NPM], on(exe, shim, target))).toEqual({ command: exe, prefix: [] });
  });

  it('skips a shim whose package is gone, and finds nothing when nothing is there', () => {
    expect(windowsHarbor([NPM], on(shim))).toBeNull();
    expect(windowsHarbor([NPM], on())).toBeNull();
  });

  it("adds npm's folder and Node's to Path, joined with ;, and passes one spelling on", () => {
    const invocation = cliInvocation(null, { ...WIN_ENV, Path: 'C:\\Windows\\System32' }, WIN_HOME, 'win32', on(shim, target, node));
    expect(invocation.env['PATH']).toBe(`C:\\Windows\\System32;${NPM};C:\\Program Files\\nodejs`);
    expect(invocation.env['Path']).toBeUndefined();
    expect(invocation).toMatchObject({ command: node, prefix: [target] });
  });

  it('keeps the launch file first: the CLI it names runs as it is', () => {
    const invocation = cliInvocation({ cli: ['C:\\h\\harbor.exe'], env: { PATH: 'C:\\n' } }, WIN_ENV, WIN_HOME, 'win32', on(shim, target, node));
    expect(invocation).toMatchObject({ command: 'C:\\h\\harbor.exe', prefix: [] });
    expect(invocation.env['PATH']).toBe('C:\\n');
  });

  it('falls back to harbor, which then reads as not found, when nothing is installed', () => {
    expect(cliInvocation(null, WIN_ENV, WIN_HOME, 'win32', on()).command).toBe('harbor');
  });

  it('adds the usual Linux folders after the PATH it was given', () => {
    expect(cliInvocation(null, { PATH: '/usr/bin' }, '/home/me', 'linux').env['PATH']).toBe(
      '/usr/bin:/opt/homebrew/bin:/usr/local/bin:/home/me/.local/bin:/home/me/.npm-global/bin:/usr/bin:/bin'
    );
  });
});

describe('"Open the file" on Windows and Linux', () => {
  const winPlace = (...files: string[]): EditorPlace => ({ platform: 'win32', home: WIN_HOME, env: WIN_ENV, exists: on(...files) });
  const linuxPlace = (path: string, ...files: string[]): EditorPlace => ({ platform: 'linux', home: '/home/me', env: { PATH: path }, exists: on(...files) });
  const file = 'C:\\Users\\me\\shop\\CLAUDE.md';

  it('finds Windows editors where their installers put them, Notepad last', () => {
    const cursor = 'C:\\Users\\me\\AppData\\Local\\Programs\\cursor\\Cursor.exe';
    const code = 'C:\\Program Files\\Microsoft VS Code\\Code.exe';
    expect(findEditors(WIN_HOME, on(cursor, code), 'win32', WIN_ENV)).toEqual(['Cursor', 'Visual Studio Code', 'Notepad']);
    expect(openInEditor('Visual Studio Code', file, winPlace(code))).toEqual({ file: code, args: [file] });
  });

  it('opens with Notepad as the last resort, and gives up on an editor that is gone', () => {
    expect(findEditors(WIN_HOME, on(), 'win32', WIN_ENV)).toEqual(['Notepad']);
    expect(openInEditor('Notepad', file, winPlace())).toEqual({ file: 'C:\\Windows\\System32\\notepad.exe', args: [file] });
    expect(openInEditor('Cursor', file, winPlace())).toBeNull();
    expect(openInEditor('Xcode', file, winPlace())).toBeNull();
  });

  it('finds Linux editors on the PATH and in the usual folders, xdg-open last', () => {
    const zed = '/home/me/.local/bin/zed';
    const code = '/opt/bin/code';
    expect(findEditors('/home/me', on(zed, code), 'linux', { PATH: '/opt/bin:relative' })).toEqual(['Visual Studio Code', 'Zed', 'Text editor']);
    expect(openInEditor('Zed', '/home/me/shop/CLAUDE.md', linuxPlace('/opt/bin', zed))).toEqual({ file: zed, args: ['/home/me/shop/CLAUDE.md'] });
    expect(openInEditor('Text editor', '/home/me/a.md', linuxPlace('', '/usr/bin/xdg-open'))).toEqual({ file: '/usr/bin/xdg-open', args: ['/home/me/a.md'] });
  });

  it('passes the path as one argument, with no shell, whatever it holds', () => {
    const code = '/usr/bin/code';
    const odd = '/home/me/my repo/$(rm -rf ~)/"x".md';
    expect(openInEditor('Visual Studio Code', odd, linuxPlace('', code))).toEqual({ file: code, args: [odd] });
  });

  it('keeps macOS as it was', () => {
    const place: EditorPlace = { platform: 'darwin', home: '/Users/me', env: {}, exists: on(posix.join('/Applications', 'Zed.app')) };
    expect(findEditors(place.home, place.exists, 'darwin')).toEqual(['Zed', 'TextEdit']);
    expect(openInEditor('Zed', '/Users/me/a.md', place)).toEqual({ file: '/usr/bin/open', args: ['-a', 'Zed', '/Users/me/a.md'] });
    expect(lastResort('darwin')).toBe('TextEdit');
  });
});

describe('the tray and the Windows build', () => {
  it('uses the menu bar template on macOS and the colour icon elsewhere', () => {
    expect(trayIconFile('darwin')).toBe('trayTemplate.png');
    expect(trayIconFile('win32')).toBe('tray.png');
    expect(trayIconFile('linux')).toBe('tray.png');
  });

  it('builds a Windows x64 zip named the way harbor app looks for it', () => {
    const root = join(__dirname, '..', '..');
    const config = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
    expect(config).toMatch(/^win:\n(?:\s.*\n)*?\s+icon: icons\/icon\.png$/m);
    expect(config).toMatch(/^win:\n(?:\s.*\n)*?\s+- target: zip\n\s+arch: \[x64\]$/m);
    expect(config).toContain('artifactName: "${productName}-${version}-${os}-${arch}.${ext}"');
    const scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['dist:win']).toContain('electron-builder --win --x64');
    expect(scripts['dist:win']).toContain('checksums.mjs release');
  });
});
