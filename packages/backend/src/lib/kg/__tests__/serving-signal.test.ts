// The three-valued serving signal.
//
// The cases below are the ones that cost something if they invert: every one of
// them decides whether the product is allowed to tell a human *"nothing serves
// this rule, consider retiring it."*

import {
  citedRecencyRank,
  describeServingState,
  resolveServingState,
} from '@/lib/kg/serving-signal';

const WINDOW = new Date('2026-08-01T00:00:00.000Z');
const INSIDE = new Date('2026-08-05T00:00:00.000Z');
const BEFORE = new Date('2026-07-01T00:00:00.000Z');

describe('resolveServingState', () => {
  it('an observation makes it served', () => {
    expect(
      resolveServingState(
        { createdAt: INSIDE, injectionCount: 0, hasObservation: true },
        { since: WINDOW }
      )
    ).toBe('served');
  });

  it('a counter tick makes it served even with no observation', () => {
    expect(
      resolveServingState(
        { createdAt: INSIDE, injectionCount: 1, hasObservation: false },
        { since: WINDOW }
      )
    ).toBe('served');
  });

  it('no record + lived entirely inside the window ⇒ never_served', () => {
    expect(
      resolveServingState(
        { createdAt: INSIDE, injectionCount: 0, hasObservation: false },
        { since: WINDOW }
      )
    ).toBe('never_served');
  });

  it('born before the window ⇒ not_measured, never never_served', () => {
    expect(
      resolveServingState(
        { createdAt: BEFORE, injectionCount: 0, hasObservation: false },
        { since: WINDOW }
      )
    ).toBe('not_measured');
  });

  it('no instrument at all ⇒ not_measured for everything', () => {
    expect(
      resolveServingState(
        { createdAt: INSIDE, injectionCount: 0, hasObservation: false },
        { since: null }
      )
    ).toBe('not_measured');
  });

  it('a row created exactly at the window boundary is measurable', () => {
    // `createdAt < since` is the gap test, so equality is inside. Pinned
    // because an off-by-one here silently moves rows between the two lanes.
    expect(
      resolveServingState(
        { createdAt: WINDOW, injectionCount: 0, hasObservation: false },
        { since: WINDOW }
      )
    ).toBe('never_served');
  });
});

describe('describeServingState', () => {
  it('never claims non-use for an unmeasured row', () => {
    const sentence = describeServingState('not_measured', null);
    expect(sentence).toBe('usage not measured for this rule');
    expect(sentence).not.toMatch(/never|unused|no session/i);
  });

  it('quotes the citation date when there is one', () => {
    expect(
      describeServingState('served', new Date('2026-08-09T10:00:00Z'))
    ).toBe('agents cited this on 2026-08-09');
  });

  it('distinguishes served-not-cited from never-served', () => {
    expect(describeServingState('served', null)).toBe(
      'served to agents, not cited'
    );
    expect(describeServingState('never_served', null)).toBe(
      'never served since it was created'
    );
  });
});

describe('citedRecencyRank', () => {
  it('sorts recent citations first and never-cited last', () => {
    const recent = new Date('2026-08-12T00:00:00Z');
    const older = new Date('2026-07-12T00:00:00Z');
    const ranked = [null, recent, older]
      .sort((a, b) => citedRecencyRank(b) - citedRecencyRank(a))
      .map((d) => d?.toISOString() ?? null);
    expect(ranked).toEqual([recent.toISOString(), older.toISOString(), null]);
  });

  it('never-cited is -1, not 0: the epoch is a real date', () => {
    // A `?? 0` here would rank a never-cited rule as "cited in 1970", which is
    // still an ordering; the bug only shows when a genuinely 1970-stamped row
    // arrives. -1 is outside the timestamp domain, so it cannot collide.
    expect(citedRecencyRank(null)).toBe(-1);
    expect(citedRecencyRank(new Date(0))).toBe(0);
    expect(citedRecencyRank(new Date(0))).toBeGreaterThan(
      citedRecencyRank(null)
    );
  });
});
