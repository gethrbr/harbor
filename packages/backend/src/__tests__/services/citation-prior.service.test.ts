import {
  type AtomObservation,
  MIN_ATOM_OBSERVATIONS,
  MIN_CELL_OBSERVATIONS,
  MIN_CORPUS_OBSERVATIONS,
  PRIOR_MULTIPLIER_CLAMP,
  type PriorObservation,
  UNCLASSIFIED,
  cellKey,
  fitAtomSuppression,
  fitCitationPrior,
  getCachedAtomSuppression,
  getCachedCitationPrior,
  loadAtomSuppression,
  priorMultiplier,
  rankBucketOf,
  resetAtomSuppressionCache,
  resetCitationPriorCache,
} from '@/services/citation-prior.service';

function obs(over: Partial<PriorObservation> = {}): PriorObservation {
  return {
    queryClasses: ['code'],
    atomType: 'convention',
    retrievalRank: 0,
    cited: false,
    alwaysOn: false,
    sessionCitedAny: true,
    promptShown: true,
    ...over,
  };
}

/** n observations of which `cited` are cited. */
function many(n: number, cited: number, over: Partial<PriorObservation> = {}) {
  return Array.from({ length: n }, (_, i) =>
    obs({ ...over, cited: i < cited })
  );
}

describe('rankBucketOf', () => {
  it('cuts at the shape measured, on 0-based ranks', () => {
    expect(rankBucketOf(0)).toBe('1');
    expect(rankBucketOf(1)).toBe('2-3');
    expect(rankBucketOf(2)).toBe('2-3');
    expect(rankBucketOf(3)).toBe('4+');
    expect(rankBucketOf(20)).toBe('4+');
  });
});

describe('fitCitationPrior: the exclusions', () => {
  it('excludes always-on atoms and reports the count', () => {
    const prior = fitCitationPrior([
      ...many(4, 4, { alwaysOn: true }), // would drag the rate up
      ...many(4, 1),
    ]);
    expect(prior.excluded.alwaysOn).toBe(4);
    expect(prior.fitted).toBe(4);
    expect(prior.globalRate).toBeCloseTo(0.25);
  });

  it('excludes sessions that cited nothing, and reports the count', () => {
    const prior = fitCitationPrior([
      ...many(6, 0, { sessionCitedAny: false }), // attention unproven
      ...many(4, 2),
    ]);
    expect(prior.excluded.attentionUnproven).toBe(6);
    expect(prior.fitted).toBe(4);
    expect(prior.globalRate).toBeCloseTo(0.5);
  });

  it('excludes the control arm, and reports the count', () => {
    const prior = fitCitationPrior([
      ...many(5, 0, { promptShown: false }),
      ...many(4, 3),
    ]);
    expect(prior.excluded.controlArm).toBe(5);
    expect(prior.fitted).toBe(4);
    expect(prior.globalRate).toBeCloseTo(0.75);
  });

  it('excludes an observation whose rank is unknown, and reports the count', () => {
    // Every observation collected before `session_retrieval_logs.ranks`
    // carries a rank that counted the always-on prefix. Mixing the two
    // definitions in one table is strictly worse than a small table: a mixed
    // one still produces a number, and the number is the confound.
    const prior = fitCitationPrior([
      ...many(7, 3, { retrievalRank: null }),
      ...many(4, 3),
    ]);
    expect(prior.excluded.rankUnknown).toBe(7);
    expect(prior.fitted).toBe(4);
  });

  it('counts an always-on atom as always-on, not as an unknown rank', () => {
    const prior = fitCitationPrior(
      many(3, 1, { alwaysOn: true, retrievalRank: null })
    );
    expect(prior.excluded.alwaysOn).toBe(3);
    expect(prior.excluded.rankUnknown).toBe(0);
  });

  it('is inert when every observation is excluded', () => {
    const prior = fitCitationPrior(many(10, 5, { alwaysOn: true }));
    expect(prior.fitted).toBe(0);
    expect(prior.cells.size).toBe(0);
    // The structural off-condition: nothing fitted, so no reorder representable.
    expect(
      priorMultiplier(prior, { queryClasses: ['code'], atomType: 'convention' })
    ).toBe(1);
  });
});

describe('fitCitationPrior: smoothing and back-off', () => {
  it('marks a thin cell backedOff and pulls its rate toward the corpus', () => {
    const prior = fitCitationPrior([
      ...many(3, 3),
      ...many(20, 0, {
        queryClasses: ['test'],
        atomType: 'doc',
        retrievalRank: 5,
      }),
    ]);
    const cell = prior.cells.get(cellKey('code', 'convention', '1'));
    expect(cell?.n).toBe(3);
    expect(cell?.backedOff).toBe(true);
    expect(cell?.observedRate).toBe(1);
    expect(cell?.rate).toBeLessThan(0.9);
  });

  it('leaves a single-cell corpus alone, because there is nothing to pull toward', () => {
    const prior = fitCitationPrior(many(3, 3));
    expect(prior.cells.get(cellKey('code', 'convention', '1'))?.rate).toBe(1);
    expect(
      priorMultiplier(prior, { queryClasses: ['code'], atomType: 'convention' })
    ).toBe(1);
  });

  it('stops backing off once a cell clears the floor', () => {
    const prior = fitCitationPrior(many(MIN_CELL_OBSERVATIONS, 5));
    const cell = prior.cells.get(cellKey('code', 'convention', '1'));
    expect(cell?.backedOff).toBe(false);
    expect(cell?.source).toBe('cell');
    expect(cell?.ci).not.toBeNull();
  });

  it('files an unclassified query under its own class, not the global bucket', () => {
    const prior = fitCitationPrior(many(4, 2, { queryClasses: [] }));
    expect(prior.rerank.has(`${UNCLASSIFIED}|convention`)).toBe(true);
  });

  it('credits a multi-class query to every class it matched', () => {
    const prior = fitCitationPrior(
      many(4, 2, { queryClasses: ['code', 'tool'] })
    );
    expect(prior.rerank.get('code|convention')?.n).toBe(4);
    expect(prior.rerank.get('tool|convention')?.n).toBe(4);
    // …but the observation is counted ONCE in the sample.
    expect(prior.fitted).toBe(4);
  });
});

describe('priorMultiplier', () => {
  it('does NOT depend on rank', () => {
    // The guard against circularity. A multiplier that sees rank demotes an atom
    // for the rank it already holds, then confirms itself on the next fit.
    const prior = fitCitationPrior([
      ...many(10, 8, { retrievalRank: 0 }),
      ...many(10, 1, { retrievalRank: 5 }),
    ]);
    // The scoring view POOLS across ranks: one cell holding all 20, not one per
    // bucket. This is what "rank-free" means mechanically, and it is the thing
    // that would break if someone keyed `rerank` by rank to "reuse" `cells`.
    expect(prior.rerank.size).toBe(1);
    expect(prior.rerank.get('code|convention')?.n).toBe(20);
    expect(prior.rerank.get('code|convention')?.cited).toBe(9);

    expect(prior.cells.get(cellKey('code', 'convention', '1'))?.n).toBe(10);
    expect(prior.cells.get(cellKey('code', 'convention', '4+'))?.n).toBe(10);

    expect(prior.byRank.get('1')?.cited).toBe(8);
    expect(prior.byRank.get('4+')?.cited).toBe(1);
  });

  it('clamps, so a thin cell cannot reorder a bundle wholesale', () => {
    const prior = fitCitationPrior([
      ...many(20, 20, { atomType: 'convention' }),
      ...many(20, 0, { atomType: 'doc' }),
    ]);
    const hot = priorMultiplier(prior, {
      queryClasses: ['code'],
      atomType: 'convention',
    });
    const cold = priorMultiplier(prior, {
      queryClasses: ['code'],
      atomType: 'doc',
    });
    expect(hot).toBeLessThanOrEqual(PRIOR_MULTIPLIER_CLAMP.max);
    expect(cold).toBeGreaterThanOrEqual(PRIOR_MULTIPLIER_CLAMP.min);
    expect(hot).toBeGreaterThan(cold);
  });

  it('is 1.0 for an atom type the prior has never seen', () => {
    const prior = fitCitationPrior(many(10, 5, { atomType: 'convention' }));
    expect(
      priorMultiplier(prior, { queryClasses: ['code'], atomType: 'skill' })
    ).toBeCloseTo(1);
  });
});

describe('getCachedCitationPrior: workspace scoping', () => {
  /** Minimal stand-in: records the `where` it was asked for, returns per-ws rows. */
  function fakePrisma(rowsByWorkspace: Record<string, PriorObservation[]>) {
    const seen: Array<string | undefined> = [];
    return {
      seen,
      client: {
        citationObservation: {
          findMany: async (args: {
            where?: { workspaceId?: string };
          }): Promise<PriorObservation[]> => {
            const ws = args.where?.workspaceId;
            seen.push(ws);
            return ws
              ? (rowsByWorkspace[ws] ?? [])
              : Object.values(rowsByWorkspace).flat();
          },
        },
      },
    };
  }

  beforeEach(() => {
    resetCitationPriorCache();
  });

  it('fits each workspace on its OWN observations', async () => {
    // `heavy` cites at 90%, `light` at 10%. Pooled, both would read ~50%.
    const fake = fakePrisma({
      heavy: many(100, 90),
      light: many(100, 10),
    });
    const client = fake.client as unknown as Parameters<
      typeof getCachedCitationPrior
    >[0];

    const heavy = await getCachedCitationPrior(client, 'heavy');
    const light = await getCachedCitationPrior(client, 'light');

    expect(heavy.globalRate).toBeGreaterThan(0.8);
    expect(light.globalRate).toBeLessThan(0.2);
    expect(fake.seen).toEqual(['heavy', 'light']);
  });

  it('does not serve one workspace a prior cached for another', async () => {
    const fake = fakePrisma({ heavy: many(100, 90), light: many(100, 10) });
    const client = fake.client as unknown as Parameters<
      typeof getCachedCitationPrior
    >[0];

    // Same `now`, so a single global cache entry would still be fresh and the
    // second call would hand back the first workspace's prior.
    const now = 1_000_000;
    const heavy = await getCachedCitationPrior(client, 'heavy', now);
    const light = await getCachedCitationPrior(client, 'light', now);

    expect(light.globalRate).not.toBeCloseTo(heavy.globalRate);
    expect(fake.seen).toHaveLength(2);
  });
});

describe('fitAtomSuppression: usage-earned per-atom suppression', () => {
  const obs = (
    atomId: string,
    served: number,
    cited: number,
    alwaysOn = false
  ): AtomObservation[] =>
    Array.from({ length: served }, (_, i) => ({
      atomId,
      cited: i < cited,
      alwaysOn,
    }));

  /** A corpus with a ~40% base rate and enough rows to clear the corpus floor. */
  const filler = (): AtomObservation[] =>
    Array.from({ length: MIN_CORPUS_OBSERVATIONS }, (_, i) => ({
      atomId: `filler_${i % 40}`,
      cited: i % 10 < 4,
      alwaysOn: false,
    }));

  it('suppresses an atom served often and cited far below the base rate', () => {
    // base rate 40%; bar is 20%. `parasite` is served 20 times, cited once (5%).
    const result = fitAtomSuppression([...filler(), ...obs('parasite', 20, 1)]);
    expect(result.has('parasite')).toBe(true);
  });

  it('leaves an atom that clears the bar alone', () => {
    const result = fitAtomSuppression([...filler(), ...obs('useful', 20, 12)]);
    expect(result.has('useful')).toBe(false);
  });

  it('will not judge an atom below MIN_ATOM_OBSERVATIONS', () => {
    // Never cited, but only four serves, so the estimate is a coin flip.
    const result = fitAtomSuppression([
      ...filler(),
      ...obs('too_new', MIN_ATOM_OBSERVATIONS - 1, 0),
    ]);
    expect(result.has('too_new')).toBe(false);
  });

  it('suppresses nothing on a corpus below MIN_CORPUS_OBSERVATIONS', () => {
    // The bar is a fraction of the base rate, so a rate fitted on a handful of
    // rows must not be allowed to act.
    expect(fitAtomSuppression(obs('parasite', 20, 0)).size).toBe(0);
  });

  it('never suppresses an always-on atom, and excludes it from the base rate', () => {
    // A standing directive is served by decision, not by ranking. Included, its
    // 0% rate would also drag the base rate down and shield real parasites.
    const result = fitAtomSuppression([
      ...filler(),
      ...obs('standing_rule', 50, 0, true),
      ...obs('parasite', 20, 1),
    ]);
    expect(result.has('standing_rule')).toBe(false);
    expect(result.has('parasite')).toBe(true);
  });

  it('suppresses nothing when the corpus never cites anything', () => {
    // A zero base rate makes the bar zero, and `< 0` is unsatisfiable. Fail
    // open rather than suppressing the entire corpus.
    const dead: AtomObservation[] = Array.from(
      { length: MIN_CORPUS_OBSERVATIONS },
      (_, i) => ({ atomId: `a_${i % 20}`, cited: false, alwaysOn: false })
    );
    expect(fitAtomSuppression(dead).size).toBe(0);
  });
});

describe('loadAtomSuppression / getCachedAtomSuppression', () => {
  /** Rows a workspace might hold: a ~40% corpus plus one never-cited atom. */
  function corpus(): AtomObservation[] {
    const rows: AtomObservation[] = [];
    for (let i = 0; i < MIN_CORPUS_OBSERVATIONS; i++) {
      rows.push({ atomId: `f_${i % 40}`, cited: i % 5 < 2, alwaysOn: false });
    }
    for (let i = 0; i < 10; i++) {
      rows.push({ atomId: 'dud', cited: false, alwaysOn: false });
    }
    for (let i = 0; i < 30; i++) {
      rows.push({ atomId: 'standing', cited: false, alwaysOn: true });
    }
    return rows;
  }

  /** A groupBy stand-in that counts the rows the way Postgres would. */
  function fakePrisma(rows: AtomObservation[]) {
    const calls: unknown[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const groupBy = async (args: {
      where: { workspaceId: string; alwaysOn: boolean };
    }) => {
      calls.push(args);
      await gate;
      const counts = new Map<string, number>();
      for (const r of rows) {
        if (r.alwaysOn !== args.where.alwaysOn) continue;
        const key = `${r.atomId}\u0000${r.cited}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return [...counts].map(([key, n]) => {
        const [atomId, cited] = key.split('\u0000');
        return { atomId, cited: cited === 'true', _count: { _all: n } };
      });
    };
    const client = {
      citationObservation: { groupBy },
    } as unknown as Parameters<typeof loadAtomSuppression>[0];
    return { client, calls, release };
  }

  beforeEach(() => {
    resetAtomSuppressionCache();
  });

  it('suppresses exactly what the row-by-row fit suppresses', async () => {
    const rows = corpus();
    const fake = fakePrisma(rows);
    fake.release();

    const fromDb = await loadAtomSuppression(fake.client, 'ws');

    expect([...fromDb].sort()).toEqual([...fitAtomSuppression(rows)].sort());
    expect(fromDb.has('dud')).toBe(true);
    expect(fromDb.has('standing')).toBe(false);
  });

  it('asks the database for counts, not rows, and leaves out alwaysOn', async () => {
    const fake = fakePrisma(corpus());
    fake.release();

    await loadAtomSuppression(fake.client, 'ws');

    expect(fake.calls).toEqual([
      expect.objectContaining({
        by: ['atomId', 'cited'],
        where: { workspaceId: 'ws', alwaysOn: false },
      }),
    ]);
  });

  it('runs ONE load when many requests miss the cache together', async () => {
    const fake = fakePrisma(corpus());

    const results = Array.from({ length: 5 }, () =>
      getCachedAtomSuppression(fake.client, 'ws', 1_000)
    );
    fake.release();
    const sets = await Promise.all(results);

    expect(fake.calls).toHaveLength(1);
    for (const s of sets) expect(s.has('dud')).toBe(true);
  });

  it('loads again after a failed load instead of caching the failure', async () => {
    let attempts = 0;
    const client = {
      citationObservation: {
        groupBy: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('P1001');
          return [];
        },
      },
    } as unknown as Parameters<typeof getCachedAtomSuppression>[0];

    await expect(getCachedAtomSuppression(client, 'ws', 1_000)).rejects.toThrow(
      'P1001'
    );
    await expect(
      getCachedAtomSuppression(client, 'ws', 1_000)
    ).resolves.toEqual(new Set());
    expect(attempts).toBe(2);
  });
});

describe('getCachedCitationPrior: single-flight', () => {
  beforeEach(() => {
    resetCitationPriorCache();
  });

  it('runs ONE table read when many requests miss the cache together', async () => {
    let reads = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = {
      citationObservation: {
        findMany: async (): Promise<PriorObservation[]> => {
          reads += 1;
          await gate;
          return many(100, 40);
        },
      },
    } as unknown as Parameters<typeof getCachedCitationPrior>[0];

    const pending = Array.from({ length: 5 }, () =>
      getCachedCitationPrior(client, 'ws', 1_000)
    );
    release();
    const priors = await Promise.all(pending);

    expect(reads).toBe(1);
    for (const p of priors) expect(p.globalRate).toBeCloseTo(0.4);
  });
});
