/**
 * Reading the author off a stored provenance.
 *
 * `Recommendation.provenance` is a `Json?` column holding an `AtomProvenance`,
 * so the author's identity arrives at the approve path as untyped JSON. This is
 * the one place that decodes it, rather than a cast repeated at each writer.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * The identity as a reader needs it.
 *
 * One select, shared by the rule list, the memory list and the review queue, so
 * three surfaces cannot disagree about who a row is by. It ships enough to name
 * the person and to say where they wrote, plus the Harbor account when somebody
 * has linked them: `user` present means render the other person, `user` null means
 * render the external person.
 *
 * `externalEmail` is deliberately absent. It is an outsider's personal
 * contact detail rather than a public handle, no surface needs it to name
 * anybody, and a select is the cheapest place to keep it out of a payload.
 * `externalName` stays: it is how the provider itself displays this person.
 */
export const AUTHOR_IDENTITY_SELECT = {
  id: true,
  source: true,
  externalId: true,
  externalHandle: true,
  externalName: true,
  externalAvatarUrl: true,
  user: { select: { id: true, name: true, email: true, avatar: true } },
} satisfies Prisma.IntegrationUserMappingSelect;

export type AuthorIdentityPayload = Prisma.IntegrationUserMappingGetPayload<{
  select: typeof AUTHOR_IDENTITY_SELECT;
}>;

/**
 * The `IntegrationUserMapping.id` stored on a provenance, or null.
 *
 * Null for every hand-written rule (nobody external authored it) and for any
 * shape this cannot read. It never means "external author unknown".
 */
export function readAuthorIdentityId(
  provenance: Prisma.JsonValue | null | undefined
): string | null {
  if (
    !provenance ||
    typeof provenance !== 'object' ||
    Array.isArray(provenance)
  ) {
    return null;
  }
  const identityId = (provenance as Record<string, unknown>).identityId;
  return typeof identityId === 'string' && identityId.length > 0
    ? identityId
    : null;
}

/**
 * The same read, confirmed against the identity that is actually there.
 *
 * Why the extra lookup. `Convention.authorIdentityId` is a real foreign key,
 * and a recommendation can sit pending for weeks. If the integration it came
 * from is disconnected meanwhile, its identities cascade away, and the approve
 * transaction would insert a dangling id that Postgres rejects. `SetNull`
 * protects rows that already exist; nothing protects an insert.
 *
 * Losing the attribution is the right trade: the knowledge is still true, and
 * whose it was is unknown.
 */
export async function resolveAuthorIdentityId(
  tx: Prisma.TransactionClient,
  provenance: Prisma.JsonValue | null | undefined
): Promise<string | null> {
  const identityId = readAuthorIdentityId(provenance);
  if (!identityId) return null;

  const identity = await tx.integrationUserMapping.findUnique({
    where: { id: identityId },
    select: { id: true },
  });
  return identity?.id ?? null;
}

/**
 * Resolve the author identity of every row in a page, in one query.
 *
 * Why this is not an `include`. A `Recommendation` names its
 * author inside the `provenance` JSON column, so Prisma has no relation to
 * traverse: the review queue would otherwise do a lookup per row, or the client
 * would do one per card. Rules and memories have a real FK and use
 * `AUTHOR_IDENTITY_SELECT` directly.
 *
 * Scoped to `workspaceId`. The id arrives from an untyped JSON blob, which can
 * carry an id from somewhere else (a copied row, a bad import, a bug). An
 * identity that does not belong to this workspace resolves to `null` rather
 * than naming a stranger from another tenant.
 *
 * Rows whose identity has been deleted (its integration was disconnected) come
 * back with `null`, the same as rows that never had one. The knowledge is still
 * true; whose it was is simply unknown.
 */
export async function attachAuthorIdentities<
  T extends { provenance: Prisma.JsonValue | null },
>(
  db: Pick<PrismaClient, 'integrationUserMapping'>,
  workspaceId: string,
  rows: T[]
): Promise<Array<T & { authorIdentity: AuthorIdentityPayload | null }>> {
  const ids = [
    ...new Set(
      rows
        .map((row) => readAuthorIdentityId(row.provenance))
        .filter((id): id is string => id !== null)
    ),
  ];
  if (ids.length === 0) {
    return rows.map((row) => ({ ...row, authorIdentity: null }));
  }

  const found = await db.integrationUserMapping.findMany({
    where: { id: { in: ids }, workspaceId },
    select: AUTHOR_IDENTITY_SELECT,
  });
  const byId = new Map(found.map((identity) => [identity.id, identity]));

  return rows.map((row) => {
    const id = readAuthorIdentityId(row.provenance);
    return { ...row, authorIdentity: (id && byId.get(id)) || null };
  });
}
