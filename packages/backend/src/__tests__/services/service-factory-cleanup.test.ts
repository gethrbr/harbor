/**
 * The hourly cleanup must keep `KnowledgeGraphService`.
 *
 * It holds the recall snapshot cache. When the cleanup dropped it, the next
 * `getKnowledgeGraphService()` built a fresh instance with empty caches, and
 * the next prompt reloaded every rule from Postgres (2 to 5 s on prod, past the
 * hook's deadline on a busy CPU), once an hour, whatever had changed.
 */
import { serviceFactory } from '@/services/service-factory';

/** Reach the private method: the invariant is about what it keeps. */
function runCleanup(): void {
  (
    serviceFactory as unknown as { cleanupUnusedServices: () => void }
  ).cleanupUnusedServices();
}

describe('ServiceFactory hourly cleanup', () => {
  it('keeps the KnowledgeGraphService instance, and still drops the others', () => {
    serviceFactory.registerServiceCreator('KnowledgeGraphService', () => ({}));
    serviceFactory.registerServiceCreator('ThrowawayService', () => ({}));
    const kg = serviceFactory.getService('KnowledgeGraphService');
    const throwaway = serviceFactory.getService('ThrowawayService');

    runCleanup();

    expect(serviceFactory.getService('KnowledgeGraphService')).toBe(kg);
    expect(serviceFactory.getService('ThrowawayService')).not.toBe(throwaway);
  });
});
