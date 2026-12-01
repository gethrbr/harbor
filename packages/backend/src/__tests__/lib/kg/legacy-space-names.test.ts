/**
 * Stored JSON from before the Project to Space rename (atom bodies, object-store
 * manifests, outbox payloads, a staged row's pending scope) still says
 * `projectId` and `s3Key`. The readers turn it into today's names.
 */
import {
  manifestWithSpaceNames,
  withSpaceNames,
} from '@/lib/kg/legacy-space-names';
import { withSpaceScopeNames } from '@/services/staging.service';

describe('withSpaceNames', () => {
  it('moves the old top-level names to the new ones', () => {
    expect(
      withSpaceNames({
        id: 'a1',
        projectId: 'sp1',
        projectIds: ['sp1'],
        s3Key: 'k',
      })
    ).toEqual({ id: 'a1', spaceId: 'sp1', spaceIds: ['sp1'], storeKey: 'k' });
  });

  it('keeps the new name when a row has both', () => {
    expect(withSpaceNames({ spaceId: 'new', projectId: 'old' })).toEqual({
      spaceId: 'new',
    });
  });

  it('returns a row with only new names as it was', () => {
    const row = { spaceId: 'sp1', storeKey: 'k' };
    expect(withSpaceNames(row)).toBe(row);
  });

  it('leaves a nested projectId alone: it names a third-party project', () => {
    const row = { spaceId: 'sp1', source: { projectId: 'jira-10001' } };
    expect(withSpaceNames(row)).toEqual(row);
  });

  it('passes anything that is not a plain object through', () => {
    expect(withSpaceNames(null)).toBeNull();
    expect(withSpaceNames('x')).toBe('x');
    expect(withSpaceNames([{ projectId: 'sp1' }])).toEqual([
      { projectId: 'sp1' },
    ]);
  });
});

describe('manifestWithSpaceNames', () => {
  it('renames the manifest and each of its atoms', () => {
    expect(
      manifestWithSpaceNames({
        projectId: 'sp1',
        atoms: [
          { id: 'a1', projectId: 'sp1', s3Key: 'k1' },
          { id: 'a2', spaceId: 'sp1', storeKey: 'k2' },
        ],
      })
    ).toEqual({
      spaceId: 'sp1',
      atoms: [
        { id: 'a1', spaceId: 'sp1', storeKey: 'k1' },
        { id: 'a2', spaceId: 'sp1', storeKey: 'k2' },
      ],
    });
  });
});

describe('withSpaceScopeNames', () => {
  it('reads the old project scope as a space scope', () => {
    expect(withSpaceScopeNames({ level: 'project', projectId: 'sp1' })).toEqual(
      {
        level: 'space',
        spaceId: 'sp1',
      }
    );
  });

  it('leaves today’s scopes and nonsense for the caller to judge', () => {
    expect(withSpaceScopeNames({ level: 'workspace' })).toEqual({
      level: 'workspace',
    });
    expect(withSpaceScopeNames({ level: 'space', spaceId: 'sp1' })).toEqual({
      level: 'space',
      spaceId: 'sp1',
    });
    expect(withSpaceScopeNames('nope')).toBe('nope');
  });
});
