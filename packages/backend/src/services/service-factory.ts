/**
 * Service Factory for lazy service creation without circular dependencies
 */

import logger from '@/lib/utils/logger';

type ServiceCreator<T = unknown> = () => T;

class ServiceFactory {
  private static instance: ServiceFactory;
  private creators: Map<string, ServiceCreator> = new Map();
  private instances: Map<string, unknown> = new Map();
  private cleanupTimer: NodeJS.Timeout | null = null;

  private constructor() {
    // Clean up unused services every hour
    this.cleanupTimer = setInterval(() => {
      this.cleanupUnusedServices();
    }, 3600000); // 1 hour
    // `unref` so this housekeeping timer cannot, by itself, keep a process
    // alive. The singleton is built at MODULE LOAD, so before this line any
    // script that transitively imported a service - a gate, a backfill, a
    // one-off query - ran its work and then sat forever with an empty visible
    // handle set. That is the whole of WT's "the push path HUNG twice outside
    // the gate harness": measured, the dispatch settled in ~450 ms and the
    // PROCESS never exited. The gates were immune only because every one of
    // them calls `process.exit()`.
    // Server behaviour is unchanged - the HTTP listener holds the loop open, so
    // an unref'd interval still fires on exactly the same cadence.
    this.cleanupTimer.unref();
  }

  static getInstance(): ServiceFactory {
    if (!ServiceFactory.instance) {
      ServiceFactory.instance = new ServiceFactory();
    }
    return ServiceFactory.instance;
  }

  registerServiceCreator<T>(
    serviceName: string,
    creator: ServiceCreator<T>
  ): void {
    this.creators.set(serviceName, creator);
  }

  getService<T = unknown>(serviceName: string): T | undefined {
    // Return cached instance if available
    if (this.instances.has(serviceName)) {
      return this.instances.get(serviceName) as T;
    }

    // Create new instance using creator function
    const creator = this.creators.get(serviceName);
    if (!creator) {
      logger.error(
        `Service ${serviceName} not registered. Available services:`,
        { availableServices: Array.from(this.creators.keys()) }
      );
      return undefined;
    }

    try {
      const instance = creator();
      if (instance) {
        this.instances.set(serviceName, instance);
        return instance as T;
      } else {
        logger.error(`Service ${serviceName} creator returned null/undefined`);
      }
    } catch (error) {
      logger.error(`Error creating service ${serviceName}:`, {
        error,
        stack: error instanceof Error ? error.stack : undefined,
      });
    }

    return undefined;
  }

  private cleanupUnusedServices(): void {
    // Only keep essential services in memory.
    // See the twin list in `service-registry.ts`.
    const essentialServices = [
      'UserService',
      // Holds the recall snapshot cache. Dropping it made the next prompt reload
      // the whole rule set from Postgres (2 to 5 s, past the hook's deadline on
      // a busy CPU) once an hour, whether or not anything had changed.
      'KnowledgeGraphService',
    ];

    for (const [serviceName] of this.instances) {
      if (!essentialServices.includes(serviceName)) {
        this.instances.delete(serviceName);
      }
    }
  }

  clearAll(): void {
    this.instances.clear();
    this.creators.clear();
  }

  getStats(): {
    totalInstances: number;
    totalCreators: number;
    serviceNames: string[];
  } {
    return {
      totalInstances: this.instances.size,
      totalCreators: this.creators.size,
      serviceNames: Array.from(this.instances.keys()),
    };
  }
}

// Export singleton instance
export const serviceFactory = ServiceFactory.getInstance();
