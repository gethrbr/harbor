// Links and right-click in the app's window.
//
// A link in a chat opens in the person's browser: https anywhere, and a dev
// server on this Mac (http://localhost:3475), which an agent names after it
// starts one. Nothing else leaves the window (file:, javascript:, custom schemes).
//
// Electron draws no right-click menu of its own, so the page had none: no Copy on
// selected words, no Paste in the box. `pageMenu` builds the Mac's usual one from
// what was right-clicked.

import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron';

import { isLocalUrl } from './project-scripts.js';

/** Whether a link may open in the person's browser: https, or a dev server on this Mac. */
export function opensInBrowser(url: string): boolean {
  return url.startsWith('https://') || isLocalUrl(url);
}

/** What the menu can do that is not a plain edit role. */
export interface PageMenuActions {
  openLink: (url: string) => void;
  copyText: (text: string) => void;
  lookUp: () => void;
}

/** The part of Electron's right-click details the menu reads. */
export type PageMenuParams = Pick<ContextMenuParams, 'linkURL' | 'selectionText' | 'isEditable' | 'editFlags'>;

/**
 * The right-click menu for what was clicked: a link opens or copies, selected
 * words copy and look up, a text box cuts, copies, pastes and selects all.
 * Empty when there is nothing to offer, so no menu shows.
 */
export function pageMenu(params: PageMenuParams, actions: PageMenuActions, platform: string): MenuItemConstructorOptions[] {
  const groups: MenuItemConstructorOptions[][] = [];
  const link = params.linkURL;
  if (link !== '' && opensInBrowser(link)) {
    groups.push([
      { label: 'Open Link in Browser', click: () => actions.openLink(link) },
      { label: 'Copy Link', click: () => actions.copyText(link) },
    ]);
  }
  const selected = params.selectionText.trim();
  if (params.isEditable) {
    groups.push([
      { role: 'undo', enabled: params.editFlags.canUndo },
      { role: 'redo', enabled: params.editFlags.canRedo },
    ]);
    groups.push([
      { role: 'cut', enabled: params.editFlags.canCut },
      { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste },
      { role: 'selectAll', enabled: params.editFlags.canSelectAll },
    ]);
  } else if (selected !== '') {
    groups.push([{ role: 'copy' }]);
  }
  if (selected !== '' && platform === 'darwin') {
    const shown = selected.length > 24 ? `${selected.slice(0, 24)}…` : selected;
    groups.push([{ label: `Look Up “${shown}”`, click: () => actions.lookUp() }]);
  }
  return groups.flatMap((group, index) => (index === 0 ? group : [{ type: 'separator' as const }, ...group]));
}
