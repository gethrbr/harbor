import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

// Background worker that drains
// ContextOutboxEvent rows enqueued atomically by approval transactions.
// Polls every POLL_INTERVAL_MS, claims up to CLAIM_BATCH rows per tick
// (FOR UPDATE SKIP LOCKED inside ContextOutboxService.claimBatch so
// horizontal scale is safe), dispatches each via ContextOutboxService.dispatch
// (which handles the kind→KG call mapping + markDone / markRetryOrFail).

const POLL_INTERVAL_MS = Number(
  process.env.CONTEXT_OUTBOX_POLL_INTERVAL_MS ?? 2000
);
const CLAIM_BATCH = Number(process.env.CONTEXT_OUTBOX_CLAIM_BATCH ?? 10);

let timer: ReturnType<typeof setInterval> | null = null;
// Mutex so a slow tick (KG service down) doesn't pile up overlapping runs
// against the same rows. A new tick is skipped if the previous is still in
// flight; the lock releases when the in-flight tick finishes.
let tickInFlight = false;

export const runContextOutboxTick = async (): Promise<{
  claimed: number;
  done: number;
  retried: number;
  failed: number;
}> => {
  const outbox = serviceRegistry.getContextOutboxService();
  const claimed = await outbox.claimBatch(CLAIM_BATCH);
  if (claimed.length === 0)
    return { claimed: 0, done: 0, retried: 0, failed: 0 };

  let done = 0;
  let retried = 0;
  let failed = 0;
  for (const row of claimed) {
    const status = await outbox.dispatch(row);
    if (status === 'DONE') done++;
    else if (status === 'FAILED') failed++;
    else retried++;
  }
  logger.info('[context-outbox] tick processed', {
    claimed: claimed.length,
    done,
    retried,
    failed,
  });
  return { claimed: claimed.length, done, retried, failed };
};

export const startContextOutboxWorker = (): void => {
  if (timer) return;
  timer = setInterval(async () => {
    if (tickInFlight) return;
    tickInFlight = true;
    try {
      await runContextOutboxTick();
    } catch (err) {
      logger.error('[context-outbox] tick crashed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      tickInFlight = false;
    }
  }, POLL_INTERVAL_MS);
  logger.info('[context-outbox] worker started', {
    intervalMs: POLL_INTERVAL_MS,
    claimBatch: CLAIM_BATCH,
  });
};

// Stop the polling tick. Returns a promise that resolves once any in-flight
// tick has settled so the graceful shutdown waits for KG calls to finish
// (or fail and re-queue) before closing the DB.
export const stopContextOutboxWorker = async (): Promise<void> => {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  const start = Date.now();
  while (tickInFlight) {
    if (Date.now() - start > 10_000) {
      logger.warn('[context-outbox] shutdown timeout: tick still in flight');
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  logger.info('[context-outbox] worker stopped');
};
