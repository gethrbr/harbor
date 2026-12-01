jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import logger from '@/lib/utils/logger';
import {
  counter,
  gauge,
  resetCounterTallies,
  snapshotCounters,
  sumCounter,
} from '@/lib/utils/metrics.util';

beforeEach(() => {
  resetCounterTallies();
  jest.clearAllMocks();
});

describe('counter tallies', () => {
  it('accumulates repeated increments under one key', () => {
    counter('kg.citation.received', {
      workspaceId: 'ws_1',
      surface: 'MCP_TOOL',
    });
    counter('kg.citation.received', {
      workspaceId: 'ws_2',
      surface: 'MCP_TOOL',
    });
    counter('kg.citation.received', {
      workspaceId: 'ws_3',
      surface: 'MCP_TOOL',
    });

    const snapshot = snapshotCounters('kg.citation');
    // Three workspaces, ONE tally key: workspaceId is dropped before keying, so
    // a thousand tenants cannot grow this map.
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toEqual({
      metric: 'kg.citation.received',
      labels: { surface: 'MCP_TOOL' },
      value: 3,
    });
  });

  it('keeps distinct low-cardinality labels apart', () => {
    counter('kg.citation.dropped', { reason: 'write_failed' });
    counter('kg.citation.dropped', { reason: 'unknown_ordinal' }, 4);
    counter('kg.citation.dropped', { reason: 'unknown_ordinal' });

    const snapshot = snapshotCounters('kg.citation');
    expect(sumCounter(snapshot, 'kg.citation.dropped')).toBe(6);
    expect(
      sumCounter(snapshot, 'kg.citation.dropped', { reason: 'write_failed' })
    ).toBe(1);
    expect(
      sumCounter(snapshot, 'kg.citation.dropped', { reason: 'unknown_ordinal' })
    ).toBe(5);
  });

  it('matches on a label SUBSET so a filter can ignore dimensions it does not care about', () => {
    counter('kg.citation.resolved', { surface: 'MCP_TOOL', state: 'cited' }, 3);
    counter('kg.citation.resolved', { surface: 'HOOK_SCRAPE', state: 'cited' });
    counter('kg.citation.resolved', { surface: 'MCP_TOOL', state: 'empty' }, 2);

    const snapshot = snapshotCounters();
    expect(
      sumCounter(snapshot, 'kg.citation.resolved', { state: 'cited' })
    ).toBe(4);
    expect(sumCounter(snapshot, 'kg.citation.resolved')).toBe(6);
  });

  it('narrows by metric prefix', () => {
    counter('kg.citation.received');
    counter('kg.context.report');

    expect(snapshotCounters('kg.citation')).toHaveLength(1);
    expect(snapshotCounters()).toHaveLength(2);
  });

  it('does not tally gauges: only counters sum meaningfully', () => {
    gauge('kg.citation.soak.rate', 0.42);
    expect(snapshotCounters()).toHaveLength(0);
  });

  it('warns ONCE per emit when it strips a forbidden label', () => {
    // The tally shares the sanitized labels with the log emit rather than
    // re-sanitizing; a second call would double every strip warning.
    counter('kg.citation.received', {
      surface: 'MCP_TOOL',
      body: 'secret',
    } as never);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(snapshotCounters()[0].labels).toEqual({ surface: 'MCP_TOOL' });
  });

  it('counts refused keys instead of dropping them silently', () => {
    // 512 is the cap; `reason` is allowlisted, so a caller inventing reasons is
    // the realistic way to reach it.
    for (let i = 0; i < 600; i++) {
      counter('kg.citation.dropped', { reason: `reason_${i}` });
    }
    const snapshot = snapshotCounters();
    const overflow = snapshot.find(
      (s) => s.metric === 'metrics.tally_keys_dropped'
    );
    expect(overflow?.value).toBe(88);
    // The cap held: 512 real keys plus the synthetic overflow entry.
    expect(snapshot).toHaveLength(513);
  });

  it('returns copies: a caller cannot mutate the registry through a snapshot', () => {
    counter('kg.citation.received', { surface: 'MCP_TOOL' });
    const first = snapshotCounters();
    (first[0] as { value: number }).value = 999;
    (first[0].labels as Record<string, string>).surface = 'TAMPERED';

    expect(snapshotCounters()[0]).toEqual({
      metric: 'kg.citation.received',
      labels: { surface: 'MCP_TOOL' },
      value: 1,
    });
  });
});
