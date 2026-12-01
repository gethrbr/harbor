/**
 * Reading the author off a stored provenance, and the foreign key that makes
 * the naive read dangerous.
 *
 * `Recommendation.provenance` is a `Json?` column, so the identity arrives at
 * the approve path untyped. `Convention.authorIdentityId` is a real FK, and a
 * recommendation can sit PENDING for weeks, long enough for the integration it
 * came from to be disconnected and its identities to cascade away. Inserting
 * the id anyway means Postgres rejects the whole approve transaction, and a
 * human clicking Approve on a perfectly valid rule gets an opaque failure.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import {
  AUTHOR_IDENTITY_SELECT,
  attachAuthorIdentities,
  readAuthorIdentityId,
  resolveAuthorIdentityId,
} from '@/lib/kg/author-identity';

const findUnique = jest.fn();
const tx = {
  integrationUserMapping: { findUnique },
} as unknown as Prisma.TransactionClient;

const findMany = jest.fn();
const db = {
  integrationUserMapping: { findMany },
} as unknown as Pick<PrismaClient, 'integrationUserMapping'>;

beforeEach(() => {
  findUnique.mockReset();
  findMany.mockReset();
});

describe('readAuthorIdentityId', () => {
  it('reads the identity a connector stamped', () => {
    expect(
      readAuthorIdentityId({
        origin: 'connector',
        connectorId: 'github',
        identityId: 'iden_octocat',
      })
    ).toBe('iden_octocat');
  });

  it('is null for a rule nobody external authored', () => {
    // The ordinary hand-written convention. Null here means "no external
    // author", never "author unknown".
    expect(readAuthorIdentityId(null)).toBeNull();
    expect(readAuthorIdentityId(undefined)).toBeNull();
    expect(readAuthorIdentityId({ origin: 'connector' })).toBeNull();
  });

  it('refuses a shape it cannot read rather than guessing', () => {
    expect(readAuthorIdentityId('iden_octocat')).toBeNull();
    expect(readAuthorIdentityId([{ identityId: 'iden_octocat' }])).toBeNull();
    expect(readAuthorIdentityId({ identityId: 42 })).toBeNull();
    expect(readAuthorIdentityId({ identityId: '' })).toBeNull();
  });
});

describe('resolveAuthorIdentityId', () => {
  it('keeps an identity that is still there', async () => {
    findUnique.mockResolvedValue({ id: 'iden_octocat' });

    await expect(
      resolveAuthorIdentityId(tx, { identityId: 'iden_octocat' })
    ).resolves.toBe('iden_octocat');
  });

  it('drops an identity that has been deleted since capture', async () => {
    findUnique.mockResolvedValue(null);

    await expect(
      resolveAuthorIdentityId(tx, { identityId: 'iden_gone' })
    ).resolves.toBeNull();
  });

  it('asks nothing when there was no identity to check', async () => {
    await expect(resolveAuthorIdentityId(tx, null)).resolves.toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });
});

/**
 * Resolving a PAGE of proposals.
 *
 * A `Recommendation` names its author inside a JSON column, so Prisma has no
 * relation to include: without this the review queue would do a lookup per row,
 * or the client would do one per card.
 */
describe('attachAuthorIdentities', () => {
  const identity = { id: 'iden_octocat', source: 'github' };

  it('resolves a whole page in ONE query, however many rows name a person', async () => {
    findMany.mockResolvedValue([identity]);

    const rows = await attachAuthorIdentities(db, 'ws_1', [
      { id: 'a', provenance: { identityId: 'iden_octocat' } },
      { id: 'b', provenance: { identityId: 'iden_octocat' } },
      { id: 'c', provenance: { identityId: 'iden_octocat' } },
    ]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => r.authorIdentity?.id)).toEqual([
      'iden_octocat',
      'iden_octocat',
      'iden_octocat',
    ]);
    // De-duplicated: one id in the `IN`, not one per row.
    expect(findMany.mock.calls[0][0].where.id.in).toEqual(['iden_octocat']);
  });

  it('scopes the lookup to the workspace the rows belong to', async () => {
    findMany.mockResolvedValue([]);

    await attachAuthorIdentities(db, 'ws_1', [
      { id: 'a', provenance: { identityId: 'iden_from_elsewhere' } },
    ]);

    expect(findMany.mock.calls[0][0].where.workspaceId).toBe('ws_1');
  });

  it('asks nothing at all for a page with no connector rows on it', async () => {
    const rows = await attachAuthorIdentities(db, 'ws_1', [
      { id: 'a', provenance: null },
      { id: 'b', provenance: { origin: 'connector' } },
    ]);

    expect(findMany).not.toHaveBeenCalled();
    expect(rows.every((r) => r.authorIdentity === null)).toBe(true);
  });

  it('degrades to null for an identity that is gone', async () => {
    findMany.mockResolvedValue([]);

    const rows = await attachAuthorIdentities(db, 'ws_1', [
      { id: 'a', provenance: { identityId: 'iden_gone' } },
    ]);

    expect(rows[0].authorIdentity).toBeNull();
  });

  it('keeps every row, in order, whether or not it names anybody', async () => {
    findMany.mockResolvedValue([identity]);

    const rows = await attachAuthorIdentities(db, 'ws_1', [
      { id: 'a', provenance: null },
      { id: 'b', provenance: { identityId: 'iden_octocat' } },
      { id: 'c', provenance: { identityId: 'iden_missing' } },
    ]);

    expect(rows.map((r) => [r.id, r.authorIdentity?.id ?? null])).toEqual([
      ['a', null],
      ['b', 'iden_octocat'],
      ['c', null],
    ]);
  });
});

describe('AUTHOR_IDENTITY_SELECT', () => {
  it('never ships an external person’s email address', () => {
    expect(AUTHOR_IDENTITY_SELECT).not.toHaveProperty('externalEmail');
  });

  it('ships what it takes to name them and to say where they wrote', () => {
    expect(Object.keys(AUTHOR_IDENTITY_SELECT).sort()).toEqual([
      'externalAvatarUrl',
      'externalHandle',
      'externalId',
      'externalName',
      'id',
      'source',
      'user',
    ]);
  });
});
