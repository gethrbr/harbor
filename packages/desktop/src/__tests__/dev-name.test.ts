import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nameDevApp as name } from '../../scripts/dev-name.mjs';

const read = (plist: string, key: string): string =>
  execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim();

describe.runIf(process.platform === 'darwin')('naming the dev Electron Harbor', () => {
  let dir = '';
  let plist = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-dev-name-'));
    plist = join(dir, 'Info.plist');
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Electron</string>
<key>CFBundleIdentifier</key><string>com.github.Electron</string>
</dict></plist>
`
    );
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('sets both bundle names, adding the one that is missing, and leaves the rest alone', () => {
    expect(name(plist, { allowOutside: true })).toEqual(['CFBundleName', 'CFBundleDisplayName']);
    expect(read(plist, 'CFBundleName')).toBe('Harbor');
    expect(read(plist, 'CFBundleDisplayName')).toBe('Harbor');
    expect(read(plist, 'CFBundleIdentifier')).toBe('com.github.Electron');
  });

  it('changes nothing the second time', () => {
    name(plist, { allowOutside: true });
    expect(name(plist, { allowOutside: true })).toEqual([]);
  });

  it('refuses a plist outside node_modules/electron', () => {
    expect(() => name(plist)).toThrow(/not inside node_modules\/electron/);
    expect(read(plist, 'CFBundleName')).toBe('Electron');
  });
});
