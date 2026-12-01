// The workspace's rules are ranked on the whole
// budget, and the person's preferences, then the how-to list, take what is
// left. Pure, so it is tested here with the real renderers.

import { renderHowToIndex } from '@/lib/how-to/how-to-text';
import { extrasBeside } from '@/lib/kg/bundle-extras';
import { renderPreferencesBlock } from '@/services/personal-preferences.service';

const PREFERENCE_LINES = ['I prefer pnpm.', 'Answer in English.'];
const HOW_TO_ITEMS = [
  { title: 'Release harborloop', whenToUse: 'a CLI change is merged' },
  { title: 'Rotate the API key', whenToUse: 'a key leaked or its holder left' },
];
const PREFS = renderPreferencesBlock(PREFERENCE_LINES) as string;
const HOWTOS = renderHowToIndex(HOW_TO_ITEMS) as string;

describe('extrasBeside', () => {
  it('serves both whole when the rules leave room for them', () => {
    const extras = extrasBeside({
      budget: 4000,
      rulesChars: 1500,
      preferenceLines: PREFERENCE_LINES,
      howToItems: HOW_TO_ITEMS,
    });

    expect(extras).toEqual({ preferences: PREFS, howTos: HOWTOS });
  });

  it('places the preferences before the list when only one fits', () => {
    const extras = extrasBeside({
      budget: 2000,
      rulesChars: 2000 - PREFS.length - 2,
      preferenceLines: PREFERENCE_LINES,
      howToItems: HOW_TO_ITEMS,
    });

    expect(extras).toEqual({ preferences: PREFS, howTos: null });
  });

  it('serves neither when the rules filled the budget', () => {
    const extras = extrasBeside({
      budget: 2000,
      rulesChars: 1990,
      preferenceLines: PREFERENCE_LINES,
      howToItems: HOW_TO_ITEMS,
    });

    expect(extras).toEqual({ preferences: null, howTos: null });
  });

  it('keeps every extra under its own share even with the whole budget free', () => {
    const long = Array.from(
      { length: 10 },
      (_, i) => `${i} ${'p'.repeat(200)}`
    );
    const extras = extrasBeside({
      budget: 2000,
      rulesChars: 0,
      preferenceLines: long,
      howToItems: [],
    });

    // Half the budget at most (`preferencesShareOf`), whole lines only.
    expect(extras.preferences!.length).toBeLessThanOrEqual(1000);
    expect(extras.howTos).toBeNull();
  });

  it('fits the rules, the extras and the separators inside the budget', () => {
    const budget = 1200;
    const rulesChars = 700;
    const { preferences, howTos } = extrasBeside({
      budget,
      rulesChars,
      preferenceLines: PREFERENCE_LINES,
      howToItems: HOW_TO_ITEMS,
    });

    const total =
      rulesChars +
      (preferences ? preferences.length + 2 : 0) +
      (howTos ? howTos.length + 2 : 0);
    expect(total).toBeLessThanOrEqual(budget);
  });
});
