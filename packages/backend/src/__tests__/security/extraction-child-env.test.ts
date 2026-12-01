/**
 * The child that parses uploaded and fetched files gets none of the app's
 * secrets. It runs on hostile input; if a parser bug ever let a file run code,
 * the code finds no AI key, install secret or database URL to take.
 */
import { childEnv } from '@/lib/utils/isolated-extraction';

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('the parsing child environment', () => {
  it('keeps only what Node needs to run', () => {
    expect(
      childEnv({
        PATH: '/usr/bin',
        NODE_ENV: 'production',
        TMPDIR: '/tmp',
        ANTHROPIC_API_KEY: 'sk-ant-test',
        OPENAI_API_KEY: 'sk-test',
        HARBOR_INSTALL_SECRET: 'install',
        DATABASE_URL: 'postgresql://x',
        JWT_SECRET: 'jwt',
      })
    ).toEqual({ PATH: '/usr/bin', NODE_ENV: 'production', TMPDIR: '/tmp' });
  });
});
