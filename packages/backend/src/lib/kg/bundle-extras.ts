// The person's preferences and the how-to list beside a hook bundle, sized to
// what the workspace's rules left of the budget.
//
// Rules first: the rules block is ranked on the full budget, and the extras
// take what it leaves. Sizing the extras first could leave the block less room
// than its own fixed wrapper, so a first prompt with both extras could serve no
// rule at all.

import {
  howToIndexAllowance,
  renderHowToIndex,
  type HowToText,
} from '@/lib/how-to/how-to-text';
import {
  preferencesShareOf,
  renderPreferencesBlock,
} from '@/services/personal-preferences.service';

/** What `besideBlock` and `withPreferences` put before each extra. */
const SEPARATOR_CHARS = 2;

interface BundleExtras {
  readonly preferences: string | null;
  readonly howTos: string | null;
}

/**
 * The extras in what the rules block left of `budget`, each still under its
 * own share of it. The preferences are seated before the list: they are the
 * person's own words, the list is titles an agent can search for anyway.
 * Either comes back `null` when not one line of it fits.
 */
export function extrasBeside(args: {
  readonly budget: number;
  /** The rendered rules block's length; 0 when it served nothing. */
  readonly rulesChars: number;
  readonly preferenceLines: readonly string[];
  readonly howToItems: readonly Pick<HowToText, 'title' | 'whenToUse'>[];
}): BundleExtras {
  let room = args.budget - args.rulesChars;
  const preferences = renderPreferencesBlock(
    args.preferenceLines,
    Math.min(preferencesShareOf(args.budget), room - SEPARATOR_CHARS)
  );
  if (preferences) room -= preferences.length + SEPARATOR_CHARS;
  const howTos = renderHowToIndex(
    args.howToItems,
    Math.min(howToIndexAllowance(args.budget), room - SEPARATOR_CHARS)
  );
  return { preferences, howTos };
}
