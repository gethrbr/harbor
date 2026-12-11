/* eslint-disable @typescript-eslint/no-require-imports -- lazy loading.
 *
 * The `require()` calls below are the point of this file:
 * `setupServiceFactory` registers a creator per service that loads the module
 * only when something first asks for it, so booting the API does not evaluate
 * every service module. `import()` would make every synchronous
 * `getXService()` accessor async. Scoped to this file; `require()` elsewhere in
 * `src/` still warns.
 */
// Import service factory for lazy loading

import { serviceFactory } from './service-factory';
import type { ImageLinks } from './storage/image-links';
import type { ObjectStorage } from './storage/object-storage';
// Type-only: erased at compile time, so the lazy-loading contract holds.

export class ServiceRegistry {
  private static instance: ServiceRegistry;
  private services: Map<string, unknown> = new Map();
  private cleanupTimer: NodeJS.Timeout | null = null;

  private constructor() {
    // Clean up unused services every hour
    this.cleanupTimer = setInterval(() => {
      this.cleanupUnusedServices();
    }, 3600000); // 1 hour
    // See the twin in `service-factory.ts`: `unref` so an hourly housekeeping
    // timer cannot hold a script's event loop open on its own. Unchanged for
    // the server, which keeps the loop alive with its listener either way.
    this.cleanupTimer.unref();

    // Setup service factory for lazy loading
    this.setupServiceFactory();
  }

  private setupServiceFactory(): void {
    // Register service creators with truly lazy loading - only require when actually needed
    serviceFactory.registerServiceCreator('GettingStartedService', () => {
      const { GettingStartedService } = require('./getting-started.service');
      return new GettingStartedService();
    });
    serviceFactory.registerServiceCreator(
      'WorkspaceService',
      () => new (require('./workspace.service').WorkspaceService)()
    );
    serviceFactory.registerServiceCreator(
      'SpaceService',
      () => new (require('@/services/space.service').SpaceService)()
    );

    // Register additional services to avoid imports
    serviceFactory.registerServiceCreator(
      'TextExtractionService',
      () => new (require('./text-extraction.service').TextExtractionService)()
    );

    // Add missing core services
    serviceFactory.registerServiceCreator(
      'UserService',
      () => new (require('@/services/user.service').UserService)()
    );
    // The folder store and its links.
    serviceFactory.registerServiceCreator(
      'ObjectStorage',
      () =>
        new (require('@/services/storage/local-folder-storage').LocalFolderStorage)()
    );
    serviceFactory.registerServiceCreator(
      'ImageLinks',
      () => new (require('@/services/storage/image-links').LocalImageLinks)()
    );

    serviceFactory.registerServiceCreator(
      'KnowledgeGraphService',
      () => new (require('./knowledge-graph.service').KnowledgeGraphService)()
    );
    serviceFactory.registerServiceCreator(
      'StagingService',
      () => new (require('./staging.service').StagingService)()
    );

    serviceFactory.registerServiceCreator(
      'ContextScopingService',
      () => new (require('./context-scoping.service').ContextScopingService)()
    );
    serviceFactory.registerServiceCreator(
      'FactService',
      () => new (require('./fact.service').FactService)()
    );
    serviceFactory.registerServiceCreator(
      'ConventionService',
      () => new (require('./convention.service').ConventionService)()
    );
    serviceFactory.registerServiceCreator(
      'GuardrailService',
      () => new (require('./guardrail.service').GuardrailService)()
    );
    serviceFactory.registerServiceCreator(
      'GuardrailSuggestionService',
      () =>
        new (require('./guardrail-suggestion.service').GuardrailSuggestionService)()
    );
    serviceFactory.registerServiceCreator(
      'KnowledgeSourceService',
      () => new (require('./knowledge-source.service').KnowledgeSourceService)()
    );
    serviceFactory.registerServiceCreator(
      'McpSetupService',
      () => new (require('./mcp-setup.service').McpSetupService)()
    );

    serviceFactory.registerServiceCreator(
      'RecommendationService',
      () => new (require('./recommendation.service').RecommendationService)()
    );
    serviceFactory.registerServiceCreator(
      'ContextOutboxService',
      () => new (require('./context-outbox.service').ContextOutboxService)()
    );
    serviceFactory.registerServiceCreator(
      'SupersedePropagatorService',
      () =>
        new (require('./supersede-propagator.service').SupersedePropagatorService)()
    );
    serviceFactory.registerServiceCreator(
      'ContextVersionService',
      () => new (require('./context-version.service').ContextVersionService)()
    );
    serviceFactory.registerServiceCreator(
      'ContextEventService',
      () => new (require('./context-event.service').ContextEventService)()
    );
    serviceFactory.registerServiceCreator(
      'ContradictionService',
      () => new (require('./contradiction.service').ContradictionService)()
    );
    serviceFactory.registerServiceCreator(
      'SupersessionService',
      () => new (require('./supersession.service').SupersessionService)()
    );
    serviceFactory.registerServiceCreator(
      'ContextStaleSnapshotService',
      () =>
        new (require('./context-stale-snapshot.service').ContextStaleSnapshotService)()
    );
    serviceFactory.registerServiceCreator(
      'ContextOverviewService',
      () => new (require('./context-overview.service').ContextOverviewService)()
    );
  }

  static getInstance(): ServiceRegistry {
    if (!ServiceRegistry.instance) {
      ServiceRegistry.instance = new ServiceRegistry();
    }
    return ServiceRegistry.instance;
  }

  private getService<T>(serviceClass: new () => T, serviceName: string): T {
    if (!this.services.has(serviceName)) {
      this.services.set(serviceName, new serviceClass());
    }
    return this.services.get(serviceName) as T;
  }

  // Singleton getters for commonly used services

  getSpaceService(): import('./space.service').SpaceService {
    return serviceFactory.getService(
      'SpaceService'
    ) as import('./space.service').SpaceService;
  }

  getUserService(): import('./user.service').UserService {
    return serviceFactory.getService(
      'UserService'
    ) as import('./user.service').UserService;
  }

  getWorkspaceService(): import('./workspace.service').WorkspaceService {
    return serviceFactory.getService(
      'WorkspaceService'
    ) as import('./workspace.service').WorkspaceService;
  }

  getTextExtractionService(): import('./text-extraction.service').TextExtractionService {
    return serviceFactory.getService(
      'TextExtractionService'
    ) as import('./text-extraction.service').TextExtractionService;
  }

  /**
   * The object store for staging, Review approve and the boot check: a folder on this machine.
   */
  getObjectStorage(): ObjectStorage {
    return serviceFactory.getService<ObjectStorage>(
      'ObjectStorage'
    ) as ObjectStorage;
  }

  /**
   * Links for avatars and logos: `LocalImageLinks`, as there is no bucket to sign against.
   */
  getImageLinks(): ImageLinks {
    return serviceFactory.getService<ImageLinks>('ImageLinks') as ImageLinks;
  }

  // Note: getWorkspaceQuotaService() and getUserWorkspaceQuotaService() removed - use AIQuotaService directly

  getGettingStartedService(): import('./getting-started.service').GettingStartedService {
    return serviceFactory.getService(
      'GettingStartedService'
    ) as import('./getting-started.service').GettingStartedService;
  }

  getKnowledgeGraphService(): import('./knowledge-graph.service').KnowledgeGraphService {
    return serviceFactory.getService(
      'KnowledgeGraphService'
    ) as import('./knowledge-graph.service').KnowledgeGraphService;
  }

  getStagingService(): import('./staging.service').StagingService {
    return serviceFactory.getService(
      'StagingService'
    ) as import('./staging.service').StagingService;
  }

  getFactService(): import('./fact.service').FactService {
    return serviceFactory.getService(
      'FactService'
    ) as import('./fact.service').FactService;
  }

  getContextScopingService(): import('./context-scoping.service').ContextScopingService {
    return serviceFactory.getService(
      'ContextScopingService'
    ) as import('./context-scoping.service').ContextScopingService;
  }

  getConventionService(): import('./convention.service').ConventionService {
    return serviceFactory.getService(
      'ConventionService'
    ) as import('./convention.service').ConventionService;
  }

  getGuardrailService(): import('./guardrail.service').GuardrailService {
    return serviceFactory.getService(
      'GuardrailService'
    ) as import('./guardrail.service').GuardrailService;
  }

  getGuardrailSuggestionService(): import('./guardrail-suggestion.service').GuardrailSuggestionService {
    return serviceFactory.getService(
      'GuardrailSuggestionService'
    ) as import('./guardrail-suggestion.service').GuardrailSuggestionService;
  }

  getKnowledgeSourceService(): import('./knowledge-source.service').KnowledgeSourceService {
    return serviceFactory.getService(
      'KnowledgeSourceService'
    ) as import('./knowledge-source.service').KnowledgeSourceService;
  }

  getMcpSetupService(): import('./mcp-setup.service').McpSetupService {
    return serviceFactory.getService(
      'McpSetupService'
    ) as import('./mcp-setup.service').McpSetupService;
  }

  getRecommendationService(): import('./recommendation.service').RecommendationService {
    return serviceFactory.getService(
      'RecommendationService'
    ) as import('./recommendation.service').RecommendationService;
  }

  getContextOutboxService(): import('./context-outbox.service').ContextOutboxService {
    return serviceFactory.getService(
      'ContextOutboxService'
    ) as import('./context-outbox.service').ContextOutboxService;
  }

  getSupersedePropagatorService(): import('./supersede-propagator.service').SupersedePropagatorService {
    return serviceFactory.getService(
      'SupersedePropagatorService'
    ) as import('./supersede-propagator.service').SupersedePropagatorService;
  }

  getContextVersionService(): import('./context-version.service').ContextVersionService {
    return serviceFactory.getService(
      'ContextVersionService'
    ) as import('./context-version.service').ContextVersionService;
  }

  getContextEventService(): import('./context-event.service').ContextEventService {
    return serviceFactory.getService(
      'ContextEventService'
    ) as import('./context-event.service').ContextEventService;
  }

  getContradictionService(): import('./contradiction.service').ContradictionService {
    return serviceFactory.getService(
      'ContradictionService'
    ) as import('./contradiction.service').ContradictionService;
  }

  getSupersessionService(): import('./supersession.service').SupersessionService {
    return serviceFactory.getService(
      'SupersessionService'
    ) as import('./supersession.service').SupersessionService;
  }

  /** The stale-rules queue (the page). */
  getContextStaleSnapshotService(): import('./context-stale-snapshot.service').ContextStaleSnapshotService {
    return serviceFactory.getService(
      'ContextStaleSnapshotService'
    ) as import('./context-stale-snapshot.service').ContextStaleSnapshotService;
  }

  getContextOverviewService(): import('./context-overview.service').ContextOverviewService {
    return serviceFactory.getService(
      'ContextOverviewService'
    ) as import('./context-overview.service').ContextOverviewService;
  }

  private cleanupUnusedServices(): void {
    // Only keep essential services in memory. This list is keyed on bare
    // `string`, so a stale name is silently a no-op rather than a compile error.
    const essentialServices = [
      'UserService',
      // Holds the recall snapshot cache. Dropping it made the next prompt reload
      // the whole rule set from Postgres (2 to 5 s, past the hook's deadline on
      // a busy CPU) once an hour, whether or not anything had changed.
      'KnowledgeGraphService',
    ];

    for (const [serviceName] of this.services) {
      if (!essentialServices.includes(serviceName)) {
        this.services.delete(serviceName);
      }
    }
  }

  // Clear all services (useful for testing or memory cleanup)
  clearAll(): void {
    this.services.clear();
  }

  // Stop the cleanup timer (needed for tests to exit properly)
  stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  // Get memory usage info
  getStats(): { totalServices: number; serviceNames: string[] } {
    return {
      totalServices: this.services.size,
      serviceNames: Array.from(this.services.keys()),
    };
  }
}

// Export singleton instance
export const serviceRegistry = ServiceRegistry.getInstance();
