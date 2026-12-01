// The names the compiled build links into ~/.harbor/bin. On Windows each hook also
// gets an `.exe` twin, because PowerShell (how Codex runs a hook there) opens a
// `.mjs` file through its association instead of executing it.

import { describe, expect, it } from 'vitest';

import { hookLinkNames } from '../install-hooks.js';

describe('hookLinkNames', () => {
  it('links the five .mjs names everywhere, and an .exe twin of each on Windows', () => {
    const posix = hookLinkNames('darwin');
    expect(posix).toHaveLength(5);
    expect(posix.every((name) => name.endsWith('.mjs'))).toBe(true);

    const windows = hookLinkNames('win32');
    expect(windows).toHaveLength(10);
    expect(windows).toEqual([...posix, ...posix.map((name) => name.replace(/\.mjs$/, '.exe'))]);
  });
});
