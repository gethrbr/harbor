/**
 * What the sensor sweep did, told apart from what it wrote.
 *
 * See `src/services/contradiction-gate.ts`. Both sweep arms there catch their
 * own failures on purpose (a measurement must never cost an admission
 * decision), and the catch writes a `logger.warn` and nothing else. So a
 * classifier that threw and a sensor that was never wired leave the same
 * absence in `atom_reality_checks`. This module reports each arm's outcome so
 * a reader can tell a swallowed failure from an empty pool.
 *
 * It is a listener rather than a row: a gate drives `captureLearning` in its
 * own process, so the arm's outcome is reachable without a schema change.
 * `logger.warn` stays where it is; this adds a reader, it does not move the
 * record.
 *
 * No product code may ever install a listener. The set is empty in every
 * deployed process, the report path is a `for` over nothing, and a listener that
 * throws is swallowed here so that observing a sweep cannot do what the sweep
 * itself is forbidden from doing. Gates and tests install; the product reports.
 */
import logger from '@/lib/utils/logger';

/** Which pool the outcome is about. The two arms fail independently, by design. */
type SensorSweepArm = 'convention' | 'fact';

/**
 * One arm's own account of itself, reported whether it succeeded or not.
 *
 * `examined: 0, error: null` is a real answer: the arm ran and the pool held
 * nothing to check, which is distinct from *"the arm threw"* and from *"the arm
 * does not exist"*.
 */
export interface SensorSweepOutcome {
  arm: SensorSweepArm;
  workspaceId: string;
  /** How many atoms the arm examined before it finished or threw. */
  examined: number;
  /** The message that ended the arm, or `null` when it ran to completion. */
  error: string | null;
}

type SensorSweepListener = (outcome: SensorSweepOutcome) => void;

const listeners = new Set<SensorSweepListener>();

/**
 * Watch every sensor-sweep arm for the life of the returned disposer.
 *
 * Returns the disposer rather than taking a name to unregister by: a gate that
 * plants rows already runs its assertions inside a `try/finally`, and a disposer
 * is the one shape that cannot leak when the body throws.
 */
export function observeSensorSweep(listener: SensorSweepListener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/**
 * Publish one arm's outcome. Never throws - a listener's failure is logged and
 * dropped, because the caller is inside the sweep and the sweep may not fail.
 */
export function reportSensorSweep(outcome: SensorSweepOutcome): void {
  for (const listener of listeners) {
    try {
      listener(outcome);
    } catch (error: unknown) {
      logger.warn('[sensor-sweep] observer threw; dropped', {
        arm: outcome.arm,
        workspaceId: outcome.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
