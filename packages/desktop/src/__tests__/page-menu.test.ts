import { describe, expect, it, vi } from 'vitest';

import { opensInBrowser, pageMenu, type PageMenuActions, type PageMenuParams } from '../page-menu.js';

const flags = {
  canUndo: false,
  canRedo: false,
  canCut: true,
  canCopy: true,
  canPaste: true,
  canSelectAll: true,
  canDelete: true,
  canEditRichly: false,
};

const params = (more: Partial<PageMenuParams> = {}): PageMenuParams => ({
  linkURL: '',
  selectionText: '',
  isEditable: false,
  editFlags: flags,
  ...more,
});

const actions = (): PageMenuActions & {
  openLink: ReturnType<typeof vi.fn<(url: string) => void>>;
  copyText: ReturnType<typeof vi.fn<(text: string) => void>>;
  lookUp: ReturnType<typeof vi.fn<() => void>>;
} => ({
  openLink: vi.fn<(url: string) => void>(),
  copyText: vi.fn<(text: string) => void>(),
  lookUp: vi.fn<() => void>(),
});

/** What the menu shows, a label or a role per row, '-' for a line. */
const rows = (items: ReturnType<typeof pageMenu>): string[] =>
  items.map((item) => (item.type === 'separator' ? '-' : (item.label ?? item.role ?? '?')));

describe('links in the window', () => {
  it('opens https and a dev server on this Mac in the browser, and nothing else', () => {
    expect(opensInBrowser('https://github.com/gethrbr/harbor')).toBe(true);
    expect(opensInBrowser('http://localhost:3475/site')).toBe(true);
    expect(opensInBrowser('http://127.0.0.1:5173')).toBe(true);
    expect(opensInBrowser('http://example.com')).toBe(false);
    expect(opensInBrowser('file:///etc/passwd')).toBe(false);
    expect(opensInBrowser('javascript:alert(1)')).toBe(false);
    expect(opensInBrowser('x-custom://open')).toBe(false);
  });
});

describe('the right-click menu', () => {
  it('copies and looks up selected words in a message', () => {
    const act = actions();
    const items = pageMenu(params({ selectionText: 'harbor local' }), act, 'darwin');
    expect(rows(items)).toEqual(['copy', '-', 'Look Up “harbor local”']);
    items[2]?.click?.({} as never, undefined, {} as never);
    expect(act.lookUp).toHaveBeenCalled();
  });

  it('opens or copies a link, and adds Copy when words are selected too', () => {
    const act = actions();
    const items = pageMenu(params({ linkURL: 'http://localhost:3475/site' }), act, 'darwin');
    expect(rows(items)).toEqual(['Open Link in Browser', 'Copy Link']);
    items[0]?.click?.({} as never, undefined, {} as never);
    items[1]?.click?.({} as never, undefined, {} as never);
    expect(act.openLink).toHaveBeenCalledWith('http://localhost:3475/site');
    expect(act.copyText).toHaveBeenCalledWith('http://localhost:3475/site');
    expect(rows(pageMenu(params({ linkURL: 'https://a.dev', selectionText: 'a.dev' }), act, 'linux'))).toEqual([
      'Open Link in Browser',
      'Copy Link',
      '-',
      'copy',
    ]);
  });

  it('offers no link it would not open', () => {
    expect(pageMenu(params({ linkURL: 'file:///etc/hosts' }), actions(), 'darwin')).toEqual([]);
  });

  it('edits in the box, with what cannot be done greyed out', () => {
    const items = pageMenu(params({ isEditable: true }), actions(), 'darwin');
    expect(rows(items)).toEqual(['undo', 'redo', '-', 'cut', 'copy', 'paste', 'selectAll']);
    expect(items.find((item) => item.role === 'undo')?.enabled).toBe(false);
    expect(items.find((item) => item.role === 'paste')?.enabled).toBe(true);
  });

  it('shows nothing on an empty spot', () => {
    expect(pageMenu(params(), actions(), 'darwin')).toEqual([]);
  });
});
