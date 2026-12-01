// First: loads `.env` and checks it before any module below reads `process.env`.
import './config/load-env';

import http from 'http';

import express, { Express } from 'express';

import logger from './lib/utils/logger';
import {
  setupSecurityMiddleware,
  setupBodyParsing,
  setupUtilityMiddleware,
} from './lib/utils/middleware';
import { setupGlobalPromiseHandlers } from './lib/utils/promise-safety';
import { setupProcessHandlers, startServer } from './lib/utils/server';
import { errorHandler, notFound } from './middleware/error-handler';
import { createApiRouter } from './routes';
import {
  LOCAL_JOBS_NOTICE,
  LOCAL_JOBS_SWITCH,
  localBackgroundJobsOff,
} from './services/local-edition/background-jobs';
import { serviceRegistry } from './services/service-registry';

// Configuration
const port = process.env.PORT || 8000;

// Initialize Express app
const app: Express = express();
// Trust exactly 1 proxy hop.
app.set('trust proxy', 1);
const server = http.createServer(app);
// Keep an idle connection open longer than any client in front of it does, so
// the server never closes one a client still counts as open.
server.keepAliveTimeout = 310_000;
// Must exceed keepAliveTimeout, or a slow header on a reused connection is cut.
server.headersTimeout = 315_000;

// Setup application
const setupApplication = (): void => {
  // Setup global promise handlers for better debugging
  setupGlobalPromiseHandlers();

  // Setup middleware in order
  setupSecurityMiddleware(app);
  setupBodyParsing(app);
  setupUtilityMiddleware(app);

  // Setup routes
  app.use('/v1', createApiRouter());

  // Setup error handling
  app.use(notFound);
  app.use(errorHandler);

  // Setup process handlers
  setupProcessHandlers(server);

  // Setup graceful shutdown. This is the only SIGTERM/SIGINT handler in the
  // process; a second one that exited when the HTTP server closed would race
  // the drain below.
  let shuttingDown = false;
  const gracefulShutdown = async () => {
    // A second signal (a repeated Ctrl-C, or SIGTERM then SIGKILL) must not
    // start a parallel drain.
    if (shuttingDown) {
      logger.warn('Shutdown already in progress: ignoring repeat signal');
      return;
    }
    shuttingDown = true;

    logger.info('Shutting down gracefully...');

    // Backstop: if any step wedges, exit rather than hang until SIGKILL.
    const watchdog = setTimeout(() => {
      logger.error('Graceful shutdown timeout, forcing exit');
      process.exit(1);
    }, 30000);
    watchdog.unref();

    // 1. Stop cron jobs and periodic cleanup
    const { stopCronJobs } = await import('./jobs/setup-cron');
    stopCronJobs();

    // Stop context-outbox worker - awaits any in-flight tick so KG calls
    // settle (or re-queue) before the DB closes.
    const { stopContextOutboxWorker } =
      await import('./jobs/context-outbox.worker');
    await stopContextOutboxWorker();

    // Last: the HTTP server, then Prisma. Everything above must already be
    // stopped, because the outbox worker needs a live Prisma client to settle.
    const { shutdownTransportsAndDb } = await import('./lib/utils/server');
    await shutdownTransportsAndDb(server);

    clearTimeout(watchdog);
    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGINT', gracefulShutdown);
};

/** The one person of a local install, then the background jobs unless they are off. */
const startLocalEdition = async (): Promise<void> => {
  const { ensureLocalIdentity } =
    await import('./services/local-edition/local-identity');
  await ensureLocalIdentity();

  if (localBackgroundJobsOff()) {
    logger.info(
      `[edition] local: background jobs are off (${LOCAL_JOBS_SWITCH}=off)`
    );
    return;
  }
  logger.info(LOCAL_JOBS_NOTICE);
  const { setupCronJobs } = await import('./jobs/setup-cron');
  setupCronJobs();
};

const main = async (): Promise<void> => {
  try {
    setupApplication();

    // Initialize service registry
    logger.info('Service registry initialized with lazy loading:', {
      stats: serviceRegistry.getStats(),
    });

    // Prove the object store is usable before anything writes to it: the
    // install's data folder (in the cloud, the object store). The jobs below write
    // Knowledge Graph atoms and CAS manifests on tight schedules, so an
    // unreachable store would surface as many failing background writes. Failing here instead lets `main()`'s catch
    // log and exit non-zero.
    await serviceRegistry.getObjectStorage().verifyBucketReachable();

    await startLocalEdition();

    // ContextOutbox worker drains KG atom side-effects enqueued
    // atomically by approval transactions. Polls every CONTEXT_OUTBOX_POLL_INTERVAL_MS.
    const { startContextOutboxWorker } =
      await import('./jobs/context-outbox.worker');
    startContextOutboxWorker();

    await startServer(server, port);
  } catch (error) {
    logger.error('Failed to start application:', { error });
    process.exit(1);
  }
};

main();
