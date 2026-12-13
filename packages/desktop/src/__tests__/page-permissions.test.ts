import { describe, expect, it } from 'vitest';

import { pageMayHave } from '../page-permissions.js';

describe('pageMayHave', () => {
  it('lets the page show notifications', () => {
    expect(pageMayHave('notifications')).toBe(true);
  });

  it('lets Copy buttons write to the clipboard, never read it', () => {
    expect(pageMayHave('clipboard-sanitized-write')).toBe(true);
    expect(pageMayHave('clipboard-read')).toBe(false);
  });

  it('refuses everything else', () => {
    for (const permission of ['media', 'geolocation', 'clipboard-read', 'midi', 'openExternal', 'fullscreen', '']) {
      expect(pageMayHave(permission)).toBe(false);
    }
  });
});
