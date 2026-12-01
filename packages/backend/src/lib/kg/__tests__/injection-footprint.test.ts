import type { PrismaClient } from '@prisma/client';

import { countSessionsForAtomKey } from '@/lib/kg/injection-footprint';

// The shared injection-footprint count used by the propagator's
// blast-radius (at cap) and by `listRoutedConflicts`' projected impact. Keyed by
// the BARE session id so a resumed tab (fresh spawn suffix) matches the receipt.

describe('countSessionsForAtomKey', () => {
  it('passes the atom key + workspace into a COUNT keyed on the BARE session id', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ count: 5 }]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaClient;

    const n = await countSessionsForAtomKey(prisma, 'ws_1', 'ka_conv_abc');

    expect(n).toBe(5);
    // Tagged-template invocation: [strings, workspaceId, atomKey].
    const [strings, workspaceId, atomKey] = queryRaw.mock.calls[0];
    expect(workspaceId).toBe('ws_1');
    expect(atomKey).toBe('ka_conv_abc');
    // Strips the fresh-per-spawn `#<n>-<rand>` suffix so distinct = distinct TABS
    // and a resumed session's bare id matches (the silent-zero fix).
    expect((strings as string[]).join('?')).toContain('split_part');
  });

  it('returns 0 when the reverse-lookup finds no sessions', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
    } as unknown as PrismaClient;

    expect(await countSessionsForAtomKey(prisma, 'ws', 'ka_conv_x')).toBe(0);
  });
});
