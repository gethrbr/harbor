/**
 * The unused-rule predicate, expressed as a WHERE clause, so a snapshot can be
 * re-checked at the moment it is written.
 *
 * See `lib/kg/unused-rule-policy.ts` (the pure predicate this shadows).
 *
 * ## Why this is a separate file from the predicate
 *
 * `unused-rule-policy.ts` states its own contract in its header: *pure in, pure
 * out, no Prisma, no clock, no env*, because a predicate that cannot be given a
 * truth table cannot be trusted with archiving somebody's rules. A
 * `Prisma.ConventionWhereInput` is none of those things. So the SQL twin lives
 * here, one import away, rather than quietly making the pure module impure.
 *
 * ## Why it is a function at all, instead of an object literal in the service
 *
 * A mocked `updateMany` proves the query text and nothing else. This
 * shape nests `OR` inside `AND` inside a `where`, which is exactly the kind of
 * thing that type-checks, reads correctly, mocks green, and then matches every
 * row in the table. Naming it means the real Postgres proof
 * (`scripts/unused-rule-sweep-proof.ts`) can run this object rather than a
 * hand-copied twin of it, which is the only version of that proof worth having.
 *
 * ## What it re-checks, and what it deliberately does not
 *
 * Only what can change between the plan and the write, which is every column a
 * person or an agent can touch to say *keep this rule*:
 *
 *   - `status`, because somebody may have archived or restored it;
 *   - `lastServedAt`, because an agent may have received it minutes ago;
 *   - `lastReviewedAt`, because somebody may have pressed "still true" or
 *     Restore, both of which stamp it;
 *   - `alwaysInject` / `autoProvisional`, because somebody may have pinned it
 *     or a capture may have re-marked it;
 *   - `expiresAt`, because an author may have given it a lifetime of their own;
 *   - `kind`, against the workspace's exempt list, because ticking GOTCHA on
 *     `/settings/workspace/brain` is the bluntest way a person has of saying
 *     *keep these*, and it is the one the plan's snapshot is most likely to
 *     miss: someone with manage rights reading a preview that alarms them is reaching for that
 *     checkbox while the run they are worried about is mid-batch.
 *
 * `createdAt` cannot change. The three exemptions that are JOINS rather than
 * columns (a guardrail citing the rule, a Space that went quiet, a memory that
 * `harbor sync` distributes as a file) are not here and cannot be: they are
 * re-derived by the plan on the next run, and a row that gained a guardrail this
 * week is simply exempt next Sunday instead.
 *
 * The exempt list lives on `WorkspaceAgentSettings`, one table away, so it is
 * passed in rather than joined. The caller re-reads it when the write phase
 * starts rather than handing over the plan's copy, which is what makes it a
 * re-check instead of a second look at the same snapshot.
 */
import type { LearningKind, Prisma } from '@prisma/client';

/**
 * Has anything happened to this rule since `cutoff` that means *keep it*?
 *
 * Both clocks are read the same way, and NULL passes on purpose: a rule that was
 * never served and never reviewed is the one the sweep is for. That is only safe
 * because criterion 7 already proved the ledger covers the whole window before
 * any of these rows were selected.
 */
// No explicit return type on these two, deliberately: the inferred literal
// type is structurally assignable to both `ConventionWhereInput` and
// `FactWhereInput`, while annotating either one makes it unusable for the
// other. That is the whole reason they can be shared rather than copied.
const noSignOfLifeSince = (cutoff: Date) => [
  { OR: [{ lastServedAt: null }, { lastServedAt: { lt: cutoff } }] },
  { OR: [{ lastReviewedAt: null }, { lastReviewedAt: { lt: cutoff } }] },
];

/**
 * A future expiry is the author's own choice of lifetime and exempts the rule.
 * A PAST one is the expiry sweep's row to take, not this policy's, but it does
 * not protect the rule from being taken here either.
 *
 * Against `now`, not against `cutoff`. Criterion 6 of the pure predicate
 * exempts a rule only while `expiresAt > now`, so passing the cutoff here made
 * the guard stricter than the policy over the whole N-day window: a rule that
 * expired ten days ago was counted in the number the person approved, took a slot
 * in the capped batch, and was then refused by this clause every single week.
 * The two clocks are different questions and the parameter list says so now.
 */
const notExpiringLater = (now: Date) => [
  { expiresAt: null },
  { expiresAt: { lte: now } },
];

export function conventionStillUnusedWhere(
  id: string,
  workspaceId: string,
  cutoff: Date,
  now: Date,
  exemptKinds: readonly LearningKind[] = []
): Prisma.ConventionWhereInput {
  return {
    id,
    workspaceId,
    status: 'ACTIVE',
    alwaysInject: false,
    autoProvisional: false,
    // Spread rather than `kind: { notIn: exemptKinds }`, because Prisma
    // reads `notIn: []` as "in the empty set is false for every row", which
    // is the answer we want, but `notIn: undefined` from a caller that
    // forgot the argument would silently drop the clause. An absent key is
    // byte for byte the query the proof script already asserts against
    // Postgres, so a workspace that exempts nothing is not quietly sent a
    // different shape than the one under test.
    ...(exemptKinds.length > 0 ? { kind: { notIn: [...exemptKinds] } } : {}),
    OR: notExpiringLater(now),
    AND: noSignOfLifeSince(cutoff),
  };
}

/**
 * The same guard, one clause shorter.
 *
 * The absence is real, not an oversight: `Fact` has no `alwaysInject`
 * column. A memory cannot be pinned always-on, so `unused-rule-policy.ts`
 * answers that question `false` for a memory for exactly the same reason. A
 * memory on trial (`autoProvisional`) is excluded here as
 * a rule on trial is.
 *
 * **There is no `kind` clause here either, and that one IS a hole this
 * signature cannot close.** `Fact` has no `kind` column: every memory is
 * `FACT` by construction, so "is this kind exempt?" is a question about
 * the whole arm rather than about the row, and there is nothing in the table to
 * put in a WHERE. The caller answers it before it gets here, which means that
 * one exemption is re-checked once per run rather than once per row. Narrowing
 * it further needs the column.
 */
export function factStillUnusedWhere(
  id: string,
  workspaceId: string,
  cutoff: Date,
  now: Date
): Prisma.FactWhereInput {
  return {
    id,
    workspaceId,
    status: 'ACTIVE',
    autoProvisional: false,
    OR: notExpiringLater(now),
    AND: noSignOfLifeSince(cutoff),
  };
}
