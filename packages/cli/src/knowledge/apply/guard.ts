import { dirname, join } from 'node:path';

import { isFileChange } from './apply.js';
import type { Change } from './changes.js';

/**
 * A file change, and a skill folder taken away or moved, must name a file this
 * Mac's last scan read: the list is the CLI's, not the server's. A new skill's
 * folder is checked against the scanned repos in skill-folders.ts. A new rules
 * file is not there yet: it must be one the scan says an agent reads there
 * (`makeable`, its `giveFiles`), or a CLAUDE.md beside an AGENTS.md it read.
 *
 * Returns why Harbor will not write, in plain words, or null when every path is
 * one the scan read.
 */
export function outsideScan(
  changes: readonly Change[],
  scanned: ReadonlySet<string>,
  makeable: ReadonlySet<string> = new Set()
): string | null {
  const scannedFor = (change: Change & { path: string }): boolean =>
    change.type === 'file-create'
      ? makeable.has(change.path) || scanned.has(join(dirname(change.path), 'AGENTS.md'))
      : scanned.has(change.path);
  const unscanned = changes
    .filter((change) => isFileChange(change) || change.type === 'skill-remove' || change.type === 'skill-move')
    .find((change) => 'path' in change && !scannedFor(change));
  if (unscanned === undefined) return null;
  return `${unscanned.path} was not in Harbor's last scan of this computer, so Harbor will not change it. Scan again, then try once more.`;
}
