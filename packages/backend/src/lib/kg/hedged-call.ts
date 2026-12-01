/**
 * A hedged request: run `call`, and if it has not settled within `afterMs`, run
 * it once more and take whichever answers first.
 *
 * For a vendor call whose slow tail is the request, not the work, such as the
 * query embed (one short text). A second copy of a request stuck in that tail is
 * expected to answer at the median; `kg.embed.hedged` counts how often the
 * backup is the one that did.
 *
 * A failure does not fire the backup. A call that fails fast (a bad key,
 * an abort) fails the same way twice, and the vendor client already retries
 * the transient ones. Only silence past `afterMs` sends a second request.
 *
 * The loser is not cancelled: it settles on its own under whatever signal the
 * caller gave `call`, and its result or error is ignored. Rejects only when
 * every started call has failed, with the last error.
 */
interface HedgedResult<T> {
  value: T;
  /** Whether the backup was started. */
  hedged: boolean;
  /** Which call answered. */
  winner: 'first' | 'second';
}

export function hedgedCall<T>(
  call: () => Promise<T>,
  afterMs: number
): Promise<HedgedResult<T>> {
  return new Promise((resolve, reject) => {
    let pending = 0;
    let hedged = false;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const start = (winner: 'first' | 'second'): void => {
      pending += 1;
      Promise.resolve()
        .then(call)
        .then(
          (value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ value, hedged, winner });
          },
          (error: unknown) => {
            pending -= 1;
            if (done || pending > 0) return;
            done = true;
            clearTimeout(timer);
            reject(error);
          }
        );
    };

    start('first');
    timer = setTimeout(() => {
      if (done) return;
      hedged = true;
      start('second');
    }, afterMs);
  });
}
