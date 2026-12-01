import fs from 'fs';
import { Server } from 'http';
import { createServer as createNetServer } from 'net';
import os from 'os';

import { prisma } from './db';
import logger from './logger';

/**
 * The interface to listen on. Unset means every one, which the cloud and the
 * Docker image need (Docker publishes the port on 127.0.0.1 alone). The native
 * local edition runs on the person's machine with nothing in front of it, so
 * its launcher sets 127.0.0.1 and the app is never reachable from the network
 * (docker/local/server/launcher.mjs).
 */
const listenOn = (
  server: Server,
  port: number | string,
  onListening: () => void
): void => {
  const host = process.env.HARBOR_LISTEN_HOST?.trim();
  if (!host) {
    server.listen(port, onListening);
    return;
  }
  server.listen(Number(port), host, onListening);
  if (host === '127.0.0.1') holdIpv6Loopback(server, Number(port));
};

/** This machine has no IPv6 loopback, so there is no `[::1]` to hold. */
const NO_IPV6_LOOPBACK = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

/**
 * Serve `[::1]:<port>` too. Clients name `localhost`, which most systems
 * resolve to `::1` first, so a port bound on 127.0.0.1 alone leaves `[::1]`
 * free for another program, even one run by another user of this machine,
 * and every token and secret sent to `localhost` would reach it. Connections
 * on `[::1]` go to the same HTTP server.
 */
export const holdIpv6Loopback = (server: Server, port: number): void => {
  const twin = createNetServer((socket) => {
    server.emit('connection', socket);
  });
  twin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code && NO_IPV6_LOOPBACK.has(error.code)) return;
    logger.error(
      `Port ${port} on [::1] is already used by another program, so localhost:${port} would reach it instead of Harbor. Stop that program, then start Harbor again.`
    );
    process.exit(1);
  });
  twin.listen(port, '::1');
  server.on('close', () => twin.close());
};

// Memory monitoring and circuit breaker state
let isMemoryPressure = false;
let consecutiveErrors = 0;
let lastErrorTime = 0;
let lastMemoryLogTime = 0;
let lastCpuUsage = process.cpuUsage();
let lastCpuMeasureTime = Date.now();
const MAX_CONSECUTIVE_ERRORS = 10;
const ERROR_RESET_TIME = 60000; // 1 minute
const MEMORY_THRESHOLD = 0.85; // 85% of available memory

/**
 * Aggressive memory cleanup when under pressure
 */
const performMemoryCleanup = (): void => {
  try {
    // Force garbage collection if available
    if (global.gc) {
      logger.info('🧹 Performing aggressive garbage collection...');
      global.gc();
    }

    // Clear require cache for non-essential modules (be careful with this)
    // Only clear if we're really under pressure
    const beforeMemory = process.memoryUsage().heapUsed;

    // Give GC time to work
    setTimeout(() => {
      const afterMemory = process.memoryUsage().heapUsed;
      const cleaned = beforeMemory - afterMemory;
      if (cleaned > 0) {
        logger.info(
          `🧹 Memory cleanup freed ${Math.round(cleaned / 1024 / 1024)}MB`
        );
      }
    }, 1000);
  } catch (error) {
    logger.error('Error during memory cleanup:', error);
  }
};

/**
 * Monitors memory and CPU usage and triggers cleanup if needed
 */
const monitorSystemUsage = (): void => {
  const usage = process.memoryUsage();
  const totalHeap = usage.heapTotal;
  const usedHeap = usage.heapUsed;
  const memoryUsagePercent = usedHeap / totalHeap;

  // Get system memory info using os module
  const totalSystemMemory = os.totalmem();
  const freeSystemMemory = os.freemem();
  const usedSystemMemory = totalSystemMemory - freeSystemMemory;
  const systemMemoryUsagePercent = usedSystemMemory / totalSystemMemory;

  // Calculate CPU usage percentage over time
  const currentCpuUsage = process.cpuUsage(lastCpuUsage);
  const currentTime = Date.now();
  const timeDiffMs = currentTime - lastCpuMeasureTime;
  const timeDiffMicroseconds = timeDiffMs * 1000;

  // CPU usage percentage calculation
  const cpuUsagePercent =
    timeDiffMicroseconds > 0
      ? ((currentCpuUsage.user + currentCpuUsage.system) /
          timeDiffMicroseconds) *
        100
      : 0;

  // Update for next measurement
  lastCpuUsage = process.cpuUsage();
  lastCpuMeasureTime = currentTime;
  if (systemMemoryUsagePercent > MEMORY_THRESHOLD) {
    if (!isMemoryPressure) {
      logger.warn(
        `High memory usage detected: ${(systemMemoryUsagePercent * 100).toFixed(2)}%`
      );
      isMemoryPressure = true;

      // Perform more aggressive cleanup
      performMemoryCleanup();
    }
  } else {
    isMemoryPressure = false;
  }

  // Log memory stats every hour in development only
  if (process.env.NODE_ENV === 'development') {
    const now = Date.now();
    if (!lastMemoryLogTime || now - lastMemoryLogTime > 3600000) {
      // Format memory values in MB for readability
      const systemUsedMB = Math.round(usedSystemMemory / 1024 / 1024);
      const systemTotalMB = Math.round(totalSystemMemory / 1024 / 1024);
      const heapUsedMB = Math.round(usedHeap / 1024 / 1024);
      const heapTotalMB = Math.round(totalHeap / 1024 / 1024);

      logger.info(
        `Memory usage: ${(systemMemoryUsagePercent * 100).toFixed(2)}% (${systemUsedMB}MB used of ${systemTotalMB}MB) | Heap: ${(memoryUsagePercent * 100).toFixed(2)}% (${heapUsedMB}MB used of ${heapTotalMB}MB) | CPU: ${cpuUsagePercent.toFixed(2)}%`
      );

      // Log additional memory details if usage is high
      if (systemMemoryUsagePercent > 0.8) {
        const memUsage = process.memoryUsage();
        logger.warn(
          `High memory detected! RSS: ${Math.round(memUsage.rss / 1024 / 1024)}MB, External: ${Math.round(memUsage.external / 1024 / 1024)}MB, ArrayBuffers: ${Math.round(memUsage.arrayBuffers / 1024 / 1024)}MB`
        );
      }

      lastMemoryLogTime = now;
    }
  }
};

/** Node's undocumented handle counters, read only for a crash log. */
interface ProcessInternals {
  _getActiveHandles?: () => unknown[];
  _getActiveRequests?: () => unknown[];
}

/**
 * Classifies errors to determine if they're truly fatal
 */
const isSystemFatalError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;

  const fatalPatterns = [
    /ENOSPC/i, // No space left on device
    /ENOMEM/i, // Out of memory
    /heap out of memory/i,
    /Maximum call stack/i,
    /RangeError.*Maximum call stack/i,
    /cannot allocate memory/i,
    /Process out of memory/i,
    /fatal error/i,
  ];

  const message = error.message || '';
  const stack = error.stack || '';
  const fullText = `${message} ${stack}`;

  return fatalPatterns.some((pattern) => pattern.test(fullText));
};

/**
 * Handles error tracking and circuit breaker logic
 */
const trackError = (): boolean => {
  const now = Date.now();

  // Reset counter if enough time has passed since last error
  if (now - lastErrorTime > ERROR_RESET_TIME) {
    consecutiveErrors = 0;
  }

  consecutiveErrors++;
  lastErrorTime = now;

  // Return true if we're in circuit breaker territory
  return consecutiveErrors >= MAX_CONSECUTIVE_ERRORS;
};

/**
 * Verifies database connection with retry logic
 */
const verifyDatabaseConnection = async (): Promise<void> => {
  let retries = 3;
  while (retries > 0) {
    try {
      await prisma.$queryRaw`SELECT 1`;
      logger.info('Database connection established successfully');
      return;
    } catch (error) {
      retries--;
      if (error instanceof Error) {
        logger.error(
          `Database connection attempt failed: ${error.message}. Retries left: ${retries}`
        );
      }

      if (retries === 0) {
        logger.error(
          'All database connection attempts failed. Server will start without DB connection.'
        );
        // Don't throw - let the server start anyway, it might recover later
        return;
      }

      // Wait before retrying
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
};

const MEMORY_LOG_INTERVAL_MS = 60_000;

/** `RssAnon` / `RssFile` in MB off `/proc/self/status`; Linux only. */
const readProcRssMb = (): { rssAnonMb?: number; rssFileMb?: number } => {
  if (process.platform !== 'linux') return {};
  const status = fs.readFileSync('/proc/self/status', 'utf-8');
  const mb = (field: string): number | undefined => {
    const match = new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(status);
    return match ? Math.round(Number(match[1]) / 1024) : undefined;
  };
  return { rssAnonMb: mb('RssAnon'), rssFileMb: mb('RssFile') };
};

/**
 * One `[memory]` line a minute, split the way an out-of-memory kill needs it.
 * Native memory (`RssAnon` minus the heap) is invisible to `heapUsed`;
 * `rssAnonMb - heapTotalMb - externalMb` is that part.
 */
const logMemorySnapshot = (): void => {
  try {
    const usage = process.memoryUsage();
    const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
    logger.info('[memory]', {
      rssMb: mb(usage.rss),
      heapUsedMb: mb(usage.heapUsed),
      heapTotalMb: mb(usage.heapTotal),
      externalMb: mb(usage.external),
      arrayBuffersMb: mb(usage.arrayBuffers),
      ...readProcRssMb(),
    });
  } catch (error) {
    logger.warn('[memory] snapshot failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
};

/**
 * Sets up ultra-robust process error handlers that keep the server running
 */
export const setupProcessHandlers = (server: Server): void => {
  // Reduced monitoring frequency to save memory
  setInterval(monitorSystemUsage, 300000); // Check every 5 minutes
  setInterval(logMemorySnapshot, MEMORY_LOG_INTERVAL_MS);

  process.on('unhandledRejection', (reason: unknown) => {
    logger.error('=== UNHANDLED REJECTION DETECTED ===');
    logger.error('Timestamp:', new Date().toISOString());

    let shouldContinue = true;

    // Handle different types of rejection reasons
    if (reason instanceof Error) {
      logger.error('Error Type:', reason.constructor.name);
      logger.error('Error Name:', reason.name);
      logger.error('Error Message:', reason.message);
      logger.error('Error Stack:', reason.stack);

      // Check if this is a truly fatal system error
      if (isSystemFatalError(reason)) {
        logger.error(
          'SYSTEM FATAL ERROR DETECTED - This is a critical system failure'
        );
        shouldContinue = false;
      } else {
        // For non-fatal errors, just log and continue
        logger.warn('Non-fatal error detected, server will continue running');
      }
    } else if (typeof reason === 'string') {
      logger.error('String rejection:', reason);
    } else if (reason === null) {
      logger.error('Null rejection');
    } else if (reason === undefined) {
      logger.error('Undefined rejection');
    } else {
      logger.error('Non-Error rejection type:', typeof reason);
      try {
        logger.error(
          'Non-Error rejection value:',
          JSON.stringify(reason, null, 2)
        );
      } catch {
        logger.error(
          'Non-Error rejection value (unstringifiable):',
          String(reason)
        );
      }
    }

    // Log context for debugging
    logger.error('Process PID:', process.pid);
    logger.error('Memory Usage:', process.memoryUsage());
    logger.error(
      'Active Handles:',
      (process as ProcessInternals)._getActiveHandles?.()?.length || 'unknown'
    );
    logger.error(
      'Active Requests:',
      (process as ProcessInternals)._getActiveRequests?.()?.length || 'unknown'
    );

    // Track consecutive errors
    const tooManyErrors = trackError();

    if (tooManyErrors) {
      logger.error(
        `Too many consecutive errors (${consecutiveErrors}), but server will still continue`
      );
      logger.error(
        'Consider checking your application logic for error sources'
      );
    }

    // Only shut down for truly catastrophic system errors AND if we have too many consecutive errors
    if (!shouldContinue && tooManyErrors && isMemoryPressure) {
      logger.error(
        'CATASTROPHIC FAILURE: System fatal error + too many consecutive errors + memory pressure'
      );
      logger.error('Server will shut down gracefully as last resort');

      // Graceful shutdown as absolute last resort
      setTimeout(() => {
        server.close(() => {
          logger.info(
            'Server closed due to catastrophic system failure. Process will exit.'
          );
          process.exit(1);
        });
      }, 5000); // Give 5 seconds for cleanup
    } else {
      logger.info('Server will continue running despite unhandled rejection');

      // Trigger garbage collection if available and we're under memory pressure
      if (isMemoryPressure && global.gc) {
        logger.info(
          'Triggering garbage collection due to memory pressure after error'
        );
        global.gc();
      }
    }

    logger.error('=== END UNHANDLED REJECTION PROCESSING ===');
  });

  process.on('uncaughtException', (err: Error, origin: string) => {
    logger.error('=== UNCAUGHT EXCEPTION DETECTED ===');
    logger.error('Timestamp:', new Date().toISOString());
    logger.error('Origin:', origin);
    // Use console.error as fallback since logger may not properly serialize Error objects
    console.error('Uncaught Exception:', err);

    // Check if this is a system fatal error
    if (isSystemFatalError(err)) {
      logger.error(
        'SYSTEM FATAL UNCAUGHT EXCEPTION - Application state may be corrupted'
      );
      logger.error('Server will shut down immediately for safety');
      process.exit(1);
    } else {
      logger.warn('Non-fatal uncaught exception, attempting to continue');
      logger.warn(
        'Note: This should still be fixed as uncaught exceptions can indicate bugs'
      );

      // Try to trigger garbage collection
      if (global.gc) {
        global.gc();
      }
    }

    logger.error('=== END UNCAUGHT EXCEPTION PROCESSING ===');
  });

  // Handle process warnings
  process.on('warning', (warning) => {
    logger.warn('Process warning detected:', {
      name: warning.name,
      message: warning.message,
      stack: warning.stack,
    });

    // Handle specific warnings that might indicate problems
    if (warning.name === 'MaxListenersExceededWarning') {
      logger.warn('Memory leak warning: Too many event listeners detected');
    }
  });

  // This module deliberately registers no SIGTERM/SIGINT handler. `app.ts`
  // owns the single handler: it awaits the BullMQ worker drain and the
  // in-flight context-outbox tick, then calls `shutdownTransportsAndDb` as its
  // last step. A second handler would exit the process before that drain.
};

/**
 * Close the network transports and the database, in dependency order. Called only
 * from the single shutdown handler in `app.ts`, after cron, the outbox worker and
 * the BullMQ workers have stopped.
 */
export const shutdownTransportsAndDb = async (
  server: Server
): Promise<void> => {
  await new Promise<void>((resolve) => {
    server.close((error) => {
      if (error) {
        // Fires when the server was never listening - not worth failing shutdown.
        logger.warn('HTTP server close reported an error:', error);
      } else {
        logger.info('HTTP server closed');
      }
      resolve();
    });
  });

  try {
    await prisma.$disconnect();
    logger.info('Database connections closed');
  } catch (error) {
    logger.error('Error closing database connections:', error);
  }
};

/**
 * Starts the server with comprehensive error handling and recovery
 */
export const startServer = async (
  server: Server,
  port: string | number
): Promise<void> => {
  try {
    // Verify database connection before starting the server (but don't fail if it's down)
    await verifyDatabaseConnection();

    listenOn(server, port, () => {
      logger.info(`🚀 Server running on port ${port}`);
      logger.info(
        'Server is configured for maximum resilience - it will not crash from unhandled rejections'
      );

      // Reset error counters on successful start
      consecutiveErrors = 0;
      lastErrorTime = 0;
    });

    // Add server error handling
    server.on('error', (error: Error) => {
      logger.error('Server error:', error);

      if (isSystemFatalError(error)) {
        logger.error('Server encountered a fatal error and must restart');
        process.exit(1);
      }
    });
  } catch (error) {
    if (error instanceof Error) {
      logger.error(`Failed to start server: ${error.message}`);

      // Even if startup fails, try to provide some recovery
      if (!isSystemFatalError(error)) {
        logger.warn('Attempting to start server in degraded mode...');

        listenOn(server, port, () => {
          logger.warn(`⚠️  Server started in degraded mode on port ${port}`);
          logger.warn(
            'Some features may not be available due to startup errors'
          );
        });
        return;
      }
    }

    logger.error('Fatal startup error, cannot continue');
    process.exit(1);
  }
};
