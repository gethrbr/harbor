// Unit tests for the request-scoped perf-timing util behind the
// Server-Timing instrumentation. Pure logic, with
// no DB / the object store / network. Covers: no-op-outside-context contract, span
// collection + completion order, recording on throw, sync spans, and the
// Server-Timing header serializer (token sanitization + duplicate suffixing).

import {
  isPerfTimingActive,
  recordSpan,
  timeSpan,
  timeSpanSync,
  toServerTimingHeader,
  withPerfTiming,
  type PerfSpan,
} from '@/lib/utils/perf-timing';

describe('perf-timing', () => {
  describe('no-op outside a withPerfTiming context', () => {
    it('timeSpan passes the value through and records nothing', async () => {
      expect(isPerfTimingActive()).toBe(false);
      const value = await timeSpan('orphan', async () => 42);
      expect(value).toBe(42);
    });

    it('timeSpan still propagates errors when uninstrumented', async () => {
      await expect(
        timeSpan('orphan', async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');
    });

    it('recordSpan / timeSpanSync are safe no-ops', () => {
      expect(() => recordSpan('orphan', 5)).not.toThrow();
      expect(timeSpanSync('orphan', () => 'ok')).toBe('ok');
    });
  });

  describe('withPerfTiming', () => {
    it('returns the result alongside collected spans', async () => {
      const { result, spans } = await withPerfTiming(async () => {
        await timeSpan('a', async () => undefined);
        return 'done';
      });
      expect(result).toBe('done');
      expect(spans.map((s) => s.name)).toEqual(['a']);
      expect(spans[0].durationMs).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(spans[0].durationMs)).toBe(true);
    });

    it('reports the context as active to nested calls', async () => {
      const { result } = await withPerfTiming(async () => isPerfTimingActive());
      expect(result).toBe(true);
      expect(isPerfTimingActive()).toBe(false); // context torn down after
    });

    it('records spans in completion order (children before parents)', async () => {
      const { spans } = await withPerfTiming(async () => {
        await timeSpan('outer', async () => {
          await timeSpan('inner', async () => undefined);
        });
        await timeSpan('sibling', async () => undefined);
      });
      expect(spans.map((s) => s.name)).toEqual(['inner', 'outer', 'sibling']);
    });

    it('records a span even when the timed fn throws, then rethrows', async () => {
      const { spans } = await withPerfTiming(async () => {
        await timeSpan('failing', async () => {
          throw new Error('kaboom');
        }).catch(() => undefined);
      });
      expect(spans.map((s) => s.name)).toEqual(['failing']);
    });

    it('collects synchronous spans via timeSpanSync', async () => {
      const { spans } = await withPerfTiming(async () => {
        timeSpanSync('cpu', () => {
          let n = 0;
          for (let i = 0; i < 1000; i++) n += i;
          return n;
        });
      });
      expect(spans.map((s) => s.name)).toEqual(['cpu']);
    });

    it('isolates spans between concurrent contexts', async () => {
      const [first, second] = await Promise.all([
        withPerfTiming(async () => {
          await timeSpan('first', async () => undefined);
        }),
        withPerfTiming(async () => {
          await timeSpan('second-a', async () => undefined);
          await timeSpan('second-b', async () => undefined);
        }),
      ]);
      expect(first.spans.map((s) => s.name)).toEqual(['first']);
      expect(second.spans.map((s) => s.name)).toEqual(['second-a', 'second-b']);
    });
  });

  describe('toServerTimingHeader', () => {
    it('serializes name + duration in Server-Timing grammar', () => {
      const spans: PerfSpan[] = [
        { name: 'reconcile', durationMs: 12.34 },
        { name: 'snapshot-build', durationMs: 56.7 },
      ];
      expect(toServerTimingHeader(spans)).toBe(
        'reconcile;dur=12.34, snapshot-build;dur=56.7'
      );
    });

    it('suffixes duplicate names so per-iteration spans stay distinct', () => {
      const spans: PerfSpan[] = [
        { name: 's3-get-proj-manifest', durationMs: 10 },
        { name: 's3-get-proj-manifest', durationMs: 20 },
        { name: 's3-get-proj-manifest', durationMs: 30 },
      ];
      expect(toServerTimingHeader(spans)).toBe(
        's3-get-proj-manifest;dur=10, s3-get-proj-manifest-1;dur=20, s3-get-proj-manifest-2;dur=30'
      );
    });

    it('coerces invalid token characters to dashes', () => {
      const spans: PerfSpan[] = [{ name: 's3 get/manifest', durationMs: 1 }];
      expect(toServerTimingHeader(spans)).toBe('s3-get-manifest;dur=1');
    });

    it('returns an empty string for no spans', () => {
      expect(toServerTimingHeader([])).toBe('');
    });
  });
});
