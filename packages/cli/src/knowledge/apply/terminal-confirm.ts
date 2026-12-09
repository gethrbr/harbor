// The confirm step in a terminal, in place of the app's diff dialog: the whole
// diff, then the app's own question as y/N. `--yes` answers yes; with no
// terminal and no `--yes` it answers no, so nothing is written. A command that
// would change Harbor's side first should refuse before that (see `harbor needs fix`).

import { askYes } from '../../console-prompt.js';
import type { SpacePromptIo } from '../../space-choice.js';
import type { Confirm } from './apply.js';
import { confirmQuestion, describeWrites } from './diff-text.js';

export interface TerminalConfirmOptions {
  readonly yes: boolean;
  readonly interactive: boolean;
  readonly io?: SpacePromptIo;
  /** The home folder, shown as `~` in the diff. */
  readonly home: string;
  /** Where the diff goes before the question (stderr, so `--json` stdout stays clean). */
  readonly show: (text: string) => void;
}

export function terminalConfirm(opts: TerminalConfirmOptions): Confirm {
  return async (plan, settings, folders) => {
    opts.show(describeWrites(plan, opts.home, settings, folders).full);
    if (opts.yes) return true;
    if (!opts.interactive) return false;
    return askYes(confirmQuestion(plan, settings, folders), opts.io);
  };
}
