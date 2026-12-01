/**
 * The burst limit: a newer rule takes an
 * older one's place with nobody asked, so one person's captures may retire at
 * most 5 live rules an hour, and the workspace at most 20. Counted from the
 * newest-wins settles themselves; a count that fails is a no.
 */

const count = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: { atomConflict: { count: (...args: unknown[]) => count(...args) } },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  DEFAULT_PER_PERSON,
  DEFAULT_PER_WORKSPACE,
  newestWinsBudgetLeft,
} from '@/services/newest-wins-budget';

const WS = 'ws_burst';
const ME = 'user_me';
const NOW = new Date('2026-11-08T12:00:00Z');

/** The two counts, told apart by whether they ask for one person. */
function counts(byPerson: number, byWorkspace: number): void {
  count.mockImplementation(
    async ({ where }: { where: { resolvedById?: string } }) =>
      where.resolvedById === undefined ? byWorkspace : byPerson
  );
}

const savedPerson = process.env.KG_NEWEST_WINS_BURST;
const savedWorkspace = process.env.KG_NEWEST_WINS_BURST_WORKSPACE;

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.KG_NEWEST_WINS_BURST;
  delete process.env.KG_NEWEST_WINS_BURST_WORKSPACE;
});

afterAll(() => {
  if (savedPerson === undefined) delete process.env.KG_NEWEST_WINS_BURST;
  else process.env.KG_NEWEST_WINS_BURST = savedPerson;
  if (savedWorkspace === undefined)
    delete process.env.KG_NEWEST_WINS_BURST_WORKSPACE;
  else process.env.KG_NEWEST_WINS_BURST_WORKSPACE = savedWorkspace;
});

describe('newestWinsBudgetLeft', () => {
  it('ships with 5 per person and 20 per workspace', () => {
    expect(DEFAULT_PER_PERSON).toBe(5);
    expect(DEFAULT_PER_WORKSPACE).toBe(20);
  });

  it('has room under both limits', async () => {
    counts(4, 19);

    await expect(newestWinsBudgetLeft(WS, ME, NOW)).resolves.toBe(true);
  });

  it('is spent at 5 for the person, whatever the workspace did', async () => {
    counts(5, 5);

    await expect(newestWinsBudgetLeft(WS, ME, NOW)).resolves.toBe(false);
  });

  it('is spent at 20 for the workspace, though the person did none', async () => {
    counts(0, 20);

    await expect(newestWinsBudgetLeft(WS, ME, NOW)).resolves.toBe(false);
  });

  it('reads the limits from the environment at call time', async () => {
    counts(5, 20);
    process.env.KG_NEWEST_WINS_BURST = '6';
    process.env.KG_NEWEST_WINS_BURST_WORKSPACE = '21';

    await expect(newestWinsBudgetLeft(WS, ME, NOW)).resolves.toBe(true);

    process.env.KG_NEWEST_WINS_BURST = '2';
    counts(2, 0);
    await expect(newestWinsBudgetLeft(WS, ME, NOW)).resolves.toBe(false);
  });

  it('falls back to the defaults on a value that is not a count', async () => {
    counts(5, 0);
    process.env.KG_NEWEST_WINS_BURST = 'lots';

    await expect(newestWinsBudgetLeft(WS, ME, NOW)).resolves.toBe(false);
  });

  it('is a no when the count fails, so the pair waits for a person', async () => {
    count.mockRejectedValue(new Error('db down'));

    await expect(newestWinsBudgetLeft(WS, ME, NOW)).resolves.toBe(false);
  });

  it('counts only newest-wins settles of the last hour, the person’s by who settled', async () => {
    counts(0, 0);

    await newestWinsBudgetLeft(WS, ME, NOW);

    expect(count).toHaveBeenCalledTimes(2);
    const wheres = count.mock.calls.map(
      (call) => (call[0] as { where: Record<string, unknown> }).where
    );
    const settled = {
      workspaceId: WS,
      resolution: 'KEEP_CHALLENGER',
      resolvedAt: { gte: new Date('2026-11-08T11:00:00Z') },
      basis: { path: ['newestWins'], equals: true },
    };
    expect(wheres).toContainEqual({ ...settled, resolvedById: ME });
    expect(wheres).toContainEqual(settled);
  });
});
