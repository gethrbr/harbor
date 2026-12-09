import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..');

/** A PNG's width and height, from its IHDR chunk. */
function pngSize(path: string): [number, number] {
  const bytes = readFileSync(path);
  expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

describe("the desktop app's icons", () => {
  it('has the Dock icon as an icns and a 1024 PNG', () => {
    expect(readFileSync(join(root, 'icons', 'icon.icns')).subarray(0, 4).toString('latin1')).toBe('icns');
    expect(pngSize(join(root, 'icons', 'icon.png'))).toEqual([1024, 1024]);
  });

  it('has the menu bar template at 18 and 36 pixels', () => {
    expect(pngSize(join(root, 'assets', 'trayTemplate.png'))).toEqual([18, 18]);
    expect(pngSize(join(root, 'assets', 'trayTemplate@2x.png'))).toEqual([36, 36]);
  });

  it('has the Windows and Linux tray icon at 16 and 32 pixels', () => {
    expect(pngSize(join(root, 'assets', 'tray.png'))).toEqual([16, 16]);
    expect(pngSize(join(root, 'assets', 'tray@2x.png'))).toEqual([32, 32]);
  });

  it('points electron-builder at them', () => {
    const config = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
    expect(config).toMatch(/^\s+buildResources: icons$/m);
    expect(config).toMatch(/^mac:\n(?:\s.*\n)*?\s+icon: icons\/icon\.icns$/m);
    expect(config).toMatch(/^linux:\n(?:\s.*\n)*?\s+icon: icons\/icon\.png$/m);
  });
});
