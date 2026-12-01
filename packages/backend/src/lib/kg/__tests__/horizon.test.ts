/**
 * The horizon parser on agent captures, and the day
 * precision it gained. The connector cases it already had stay in
 * `__tests__/connectors/slack-connector.test.ts`.
 */
import {
  horizonInCapture,
  resolveCaptureHorizon,
  resolveHorizon,
} from '@/lib/kg/horizon';

const now = new Date('2026-10-04T12:00:00.000Z');
const endOf = (day: string): string => `${day}T23:59:59.999Z`;

describe('resolveHorizon: day precision', () => {
  it('reads an ISO day as the end of that day, not the end of its year', () => {
    expect(resolveHorizon('until 2026-10-08', now)).toBe(endOf('2026-10-08'));
    expect(resolveHorizon('2026-10-08T17:00:00Z', now)).toBe(
      endOf('2026-10-08')
    );
  });

  it('reads a written day with its year', () => {
    expect(resolveHorizon('Oct 9, 2026', now)).toBe(endOf('2026-10-09'));
    expect(resolveHorizon('October 9th 2026', now)).toBe(endOf('2026-10-09'));
    expect(resolveHorizon('9 Sept 2027', now)).toBe(endOf('2027-09-09'));
  });

  it('keeps today alive until it ends, and refuses a day already gone', () => {
    expect(resolveHorizon('2026-10-04', now)).toBe(endOf('2026-10-04'));
    expect(resolveHorizon('2026-10-03', now)).toBeUndefined();
  });

  it('refuses a day that does not exist instead of falling back to the year', () => {
    expect(resolveHorizon('until 2026-02-30', now)).toBeUndefined();
    expect(resolveHorizon('until 2026-13-01', now)).toBeUndefined();
  });

  it('reads a three-letter month without matching inside a word', () => {
    expect(resolveHorizon('Oct 2026', now)).toBe(endOf('2026-10-31'));
    // "dec" in "decided" and "mar" in "marketing" are not months: bare year.
    expect(resolveHorizon('decided in 2027', now)).toBe(endOf('2027-12-31'));
    expect(resolveHorizon('marketing plan 2027', now)).toBe(
      endOf('2027-12-31')
    );
  });

  it('stays strict for connectors: a weekday alone is not a horizon', () => {
    expect(resolveHorizon('until Thursday', now)).toBeUndefined();
    expect(resolveHorizon('tomorrow', now)).toBeUndefined();
  });
});

describe('resolveCaptureHorizon: the `until` an agent passes', () => {
  it('counts a weekday from today', () => {
    expect(resolveCaptureHorizon('Thursday', now)).toBe(endOf('2026-10-08'));
    expect(resolveCaptureHorizon('next Thursday', now)).toBe(
      endOf('2026-10-08')
    );
    expect(resolveCaptureHorizon('tomorrow', now)).toBe(endOf('2026-10-05'));
  });

  it("reads today's weekday as next week's", () => {
    expect(resolveCaptureHorizon('Sunday', now)).toBe(endOf('2026-10-11'));
  });

  it('takes everything resolveHorizon takes', () => {
    expect(resolveCaptureHorizon('2026-10-08', now)).toBe(endOf('2026-10-08'));
    expect(resolveCaptureHorizon('Q4', now)).toBe(endOf('2026-12-31'));
  });

  it('names nothing for a phrase with no day in it', () => {
    expect(resolveCaptureHorizon('soon', now)).toBeUndefined();
    expect(resolveCaptureHorizon('when the migration lands', now)).toBe(
      undefined
    );
  });
});

describe('horizonInCapture: a date stated in the sentence', () => {
  it("finds the plan's pass-line capture", () => {
    expect(
      horizonInCapture('Staging DB is read-only until Thursday 2026-10-08', now)
    ).toBe(endOf('2026-10-08'));
  });

  it('reads a weekday, tomorrow, a written day and a quarter after the cue', () => {
    expect(horizonInCapture('Staging is read-only until Thursday.', now)).toBe(
      endOf('2026-10-08')
    );
    expect(horizonInCapture('Do not deploy till Friday', now)).toBe(
      endOf('2026-10-09')
    );
    expect(horizonInCapture('Freeze merges until tomorrow', now)).toBe(
      endOf('2026-10-05')
    );
    expect(
      horizonInCapture('Code freeze until Oct 9, 2026, then merge freely', now)
    ).toBe(endOf('2026-10-09'));
    expect(horizonInCapture('Do not bump React until Q1 2027', now)).toBe(
      endOf('2027-03-31')
    );
  });

  it('skips a cue whose words do not start with a date, and keeps looking', () => {
    expect(
      horizonInCapture(
        'Wait until CI is green; staging is frozen until 2026-10-08',
        now
      )
    ).toBe(endOf('2026-10-08'));
  });

  it('leaves a standing rule undated', () => {
    expect(
      horizonInCapture('Wait until CI is green before merging', now)
    ).toBeUndefined();
    // The date belongs to something else.
    expect(
      horizonInCapture('Keep both writers until the 2027 cutover', now)
    ).toBeUndefined();
    // "through" is not a cue: this is a standing ritual, not a deadline.
    expect(
      horizonInCapture('We go through the 2026 budget every Monday', now)
    ).toBeUndefined();
    // A date that already passed is history, not an expiry.
    expect(
      horizonInCapture('Deploys were frozen until 2025-03-01', now)
    ).toBeUndefined();
  });

  it('does not let a later clause lend its year to the cue', () => {
    expect(
      horizonInCapture('Use the old API until Thursday, then the 2027 one', now)
    ).toBe(endOf('2026-10-08'));
  });
});

describe('horizonInCapture: a dated plan', () => {
  it('reads a full date after "on" or "scheduled for"', () => {
    expect(
      horizonInCapture('Stealth ends on Sunday 2026-10-11; no posts', now)
    ).toBe(endOf('2026-10-11'));
    expect(
      horizonInCapture(
        'The payments migration is scheduled for Oct 14, 2026',
        now
      )
    ).toBe(endOf('2026-10-14'));
    expect(horizonInCapture('Demo on 15 October 2026 at 10:00', now)).toBe(
      endOf('2026-10-15')
    );
  });

  it('reads a weekday written beside its date', () => {
    expect(horizonInCapture('Launch is Wednesday 2026-10-14', now)).toBe(
      endOf('2026-10-14')
    );
  });

  it('keeps a rule with several dated parts until the last one', () => {
    expect(horizonInCapture('Beta on 2026-10-14, GA on 2026-10-20', now)).toBe(
      endOf('2026-10-20')
    );
  });

  it('lets an "until" in the same sentence decide', () => {
    expect(
      horizonInCapture('Freeze until 2026-10-08; launch on 2026-10-14', now)
    ).toBe(endOf('2026-10-08'));
  });

  it('never dates a deadline: "by" is not a cue', () => {
    expect(
      horizonInCapture('Migrate every caller to v2 by 2026-11-01', now)
    ).toBeUndefined();
  });

  it('never dates history, today included', () => {
    expect(
      horizonInCapture('We decided on 2026-09-28 to drop the beta flag', now)
    ).toBeUndefined();
    // Said on the 4th: the release is done, not planned.
    expect(
      horizonInCapture('Shipped the release on 2026-10-04', now)
    ).toBeUndefined();
  });

  it('needs a full date', () => {
    expect(horizonInCapture('The sync runs on Sunday', now)).toBeUndefined();
    expect(horizonInCapture('Demo on Oct 14 for Acme', now)).toBeUndefined();
    expect(
      horizonInCapture('Read the changelog on github.com/acme/2026-10-14', now)
    ).toBeUndefined();
  });

  it('skips a weekday that does not fall on its date', () => {
    expect(
      horizonInCapture('Launch is Tuesday 2026-10-14', now)
    ).toBeUndefined();
  });

  it('skips a range rather than guess which end', () => {
    expect(
      horizonInCapture('Office closed on 2026-10-12 to 2026-10-16', now)
    ).toBeUndefined();
    expect(
      horizonInCapture('Code freeze on 2026-10-12 - 2026-10-16', now)
    ).toBeUndefined();
  });

  it('refuses a day that does not exist', () => {
    expect(horizonInCapture('Release on 2027-02-30', now)).toBeUndefined();
  });

  it.each([
    'Node 18 support ends 2027-04-30, so CI must always use Node 20',
    'Signing cert expires 2027-03-01; renew it with runbook X',
  ])('never dates a rationale: %s', (text) => {
    expect(horizonInCapture(text, now)).toBeUndefined();
  });

  it('still dates a freeze that says "until"', () => {
    expect(horizonInCapture('Deploy freeze until 2026-11-01', now)).toBe(
      endOf('2026-11-01')
    );
  });

  it('never dates a deadline: "due" and "deadline" are not cues', () => {
    expect(
      horizonInCapture('The Reddit post is due 2026-10-31', now)
    ).toBeUndefined();
    expect(
      horizonInCapture(
        'Deadline 2026-11-02 for every caller to move to v2',
        now
      )
    ).toBeUndefined();
  });

  it.each([
    'Free limits apply from Monday 2026-11-02',
    'Pro costs $24 a month starting on 2026-11-01',
    'Effective on 2026-11-01, every PR needs two approvals',
    'The new rate limits take effect on 2026-11-01',
    'Sign-up goes live on Sunday 2026-11-01',
    'Read-only mode begins on 2026-11-01',
    'After Sunday 2026-11-01, posts may name Harbor',
    'As of Monday 2026-11-02 the API is read-only',
    'The new budget applies to every workspace on 2026-11-01',
  ])('never dates a start: %s', (text) => {
    expect(horizonInCapture(text, now)).toBeUndefined();
  });

  /**
   * A change that lasts is a start too. Each rule below is
   * the rule from its date on, and was archived on it. MUTATION: drop the
   * change words from `START_SENSE` and it goes red.
   */
  it.each([
    'X is deprecated on 2026-12-01, use Y',
    'The v1 endpoint is removed on 2026-12-01, so callers must use v2',
    'Cutover to the v2 API on 2026-11-02, callers must use v2',
    'BillingV2 is required on 2026-11-02 for all new code',
    'Two approvals are enforced on Monday 2026-11-02',
    'The old flag is disabled on 2026-11-02; do not reference it',
    'We switch to pnpm on 2026-11-02; use pnpm for new scripts',
    'CI moved to Node 22 on 2026-11-02',
  ])('never dates a change that lasts: %s', (text) => {
    expect(horizonInCapture(text, now)).toBeUndefined();
  });

  it('still dates a plan that is over once it happens', () => {
    expect(horizonInCapture('The payments launch is on 2026-11-02', now)).toBe(
      endOf('2026-11-02')
    );
    expect(
      horizonInCapture(
        'The cutover is done; the freeze ends on 2026-11-02',
        now
      )
    ).toBe(endOf('2026-11-02'));
  });

  it('dates the end of a plan even when the clause before it started one', () => {
    expect(
      horizonInCapture(
        'Starting today the docs are frozen; the freeze ends on 2026-10-11',
        now
      )
    ).toBe(endOf('2026-10-11'));
  });

  it('never dates history, the stealth plan included, once its day has passed', () => {
    const plan =
      'Dana decided on 2026-09-28 to end LinkedIn stealth on Sunday 2026-10-04 at 08:30 Israel time with a launch post';
    expect(horizonInCapture(plan, new Date('2026-09-30T12:00:00.000Z'))).toBe(
      endOf('2026-10-04')
    );
    // Recorded on the 4th or later, it is history.
    expect(horizonInCapture(plan, now)).toBeUndefined();
    expect(
      horizonInCapture('The trial ends 2026-09-30 for Acme', now)
    ).toBeUndefined();
  });
});
