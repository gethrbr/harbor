jest.mock('@prisma/client', () => ({
  PrismaClient: class {
    constructor(public options?: unknown) {}
  },
}));

import { withPoolDefaults } from '@/lib/utils/db';

describe('withPoolDefaults', () => {
  it('adds both defaults to a URL that carries no query string', () => {
    expect(withPoolDefaults('postgresql://u:p@host:5432/db')).toBe(
      'postgresql://u:p@host:5432/db?connection_limit=20&pool_timeout=10'
    );
  });

  it('appends with & when a query string already exists', () => {
    expect(
      withPoolDefaults('postgresql://u:p@host:5432/db?schema=public')
    ).toBe(
      'postgresql://u:p@host:5432/db?schema=public&connection_limit=20&pool_timeout=10'
    );
  });

  it('never overrides a value the deploy set deliberately', () => {
    // This is what keeps it a DEFAULT. An operator who has sized the pool for a
    // bigger task must not have it silently reset by a redeploy.
    expect(
      withPoolDefaults('postgresql://u:p@host/db?connection_limit=50')
    ).toBe('postgresql://u:p@host/db?connection_limit=50&pool_timeout=10');
  });

  it('is a no-op when both are already present', () => {
    const url = 'postgresql://u:p@host/db?connection_limit=5&pool_timeout=2';
    expect(withPoolDefaults(url)).toBe(url);
  });

  it('leaves a credential byte-for-byte alone', () => {
    const url =
      'postgresql://user:p%40ss%2Fw0rd%21@host:5432/db?sslmode=require';
    const result = withPoolDefaults(url);
    expect(result.startsWith(url)).toBe(true);
    expect(result).toContain('p%40ss%2Fw0rd%21');
  });
});
