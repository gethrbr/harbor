/**
 * `lib/utils/server.ts`: the process handlers keep the server up on an
 * ordinary failure and exit on a fatal one, startup waits for the database
 * and listens on the address it is given, and shutdown closes the server and
 * then the database.
 */
import { createServer, type Server } from 'node:http';
import os from 'node:os';

const queryRaw = jest.fn();
const disconnect = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => queryRaw(...args),
    $disconnect: () => disconnect(),
  },
}));

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('@/lib/utils/logger', () => ({ __esModule: true, default: logger }));

import {
  setupProcessHandlers,
  shutdownTransportsAndDb,
  startServer,
} from '@/lib/utils/server';

type Listener = (...args: unknown[]) => void;

/** Logged lines, flattened to one string per call, for `toContain` checks. */
function logged(fn: jest.Mock): string[] {
  return fn.mock.calls.map((call: unknown[]) =>
    call
      .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
      .join(' ')
  );
}

describe('setupProcessHandlers', () => {
  const listeners = new Map<string, Listener>();
  let exit: jest.SpyInstance;
  let onSpy: jest.SpyInstance;
  let consoleError: jest.SpyInstance;
  const server = { close: jest.fn() } as unknown as Server;

  beforeAll(() => {
    jest.useFakeTimers();
    onSpy = jest.spyOn(process, 'on').mockImplementation(((
      event: string,
      listener: Listener
    ) => {
      listeners.set(event, listener);
      return process;
    }) as typeof process.on);
    setupProcessHandlers(server);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    exit = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as typeof process.exit);
    consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    exit.mockRestore();
    consoleError.mockRestore();
  });

  afterAll(() => {
    onSpy.mockRestore();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('listens for rejections, exceptions and warnings', () => {
    expect([...listeners.keys()].sort()).toEqual([
      'uncaughtException',
      'unhandledRejection',
      'warning',
    ]);
  });

  it('keeps running after an ordinary rejected promise', () => {
    listeners.get('unhandledRejection')!(new Error('a request failed'));

    expect(logged(logger.error)).toContain('Error Message: a request failed');
    expect(logged(logger.warn)).toContain(
      'Non-fatal error detected, server will continue running'
    );
    expect(logged(logger.info)).toContain(
      'Server will continue running despite unhandled rejection'
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it('names a fatal rejection but does not exit on one alone', () => {
    listeners.get('unhandledRejection')!(
      new Error('ENOSPC: no space left on device')
    );

    expect(logged(logger.error)).toContain(
      'SYSTEM FATAL ERROR DETECTED - This is a critical system failure'
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    ['a string', 'boom', 'String rejection: boom'],
    ['null', null, 'Null rejection'],
    ['undefined', undefined, 'Undefined rejection'],
    ['an object', { code: 7 }, 'Non-Error rejection type: object'],
  ])('describes a rejection with %s', (_label, reason, line) => {
    listeners.get('unhandledRejection')!(reason);

    expect(logged(logger.error)).toContain(line);
  });

  it('still logs a rejection value that cannot be turned into JSON', () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;

    listeners.get('unhandledRejection')!(circular);

    expect(logged(logger.error)).toContain(
      'Non-Error rejection value (unstringifiable): [object Object]'
    );
  });

  it('warns after ten rejections in a row and keeps running', () => {
    for (let i = 0; i < 10; i++)
      listeners.get('unhandledRejection')!(new Error(`failure ${i}`));

    expect(
      logged(logger.error).some((line) =>
        line.startsWith('Too many consecutive errors')
      )
    ).toBe(true);
    expect(exit).not.toHaveBeenCalled();
  });

  it('carries on after an ordinary uncaught exception', () => {
    listeners.get('uncaughtException')!(
      new Error('a handler threw'),
      'uncaughtException'
    );

    expect(logged(logger.warn)).toContain(
      'Non-fatal uncaught exception, attempting to continue'
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it('exits on a fatal uncaught exception', () => {
    listeners.get('uncaughtException')!(
      new Error('JavaScript heap out of memory'),
      'uncaughtException'
    );

    expect(exit).toHaveBeenCalledWith(1);
  });

  it('logs a process warning, and calls out a listener leak', () => {
    const warning = Object.assign(new Error('11 listeners added'), {
      name: 'MaxListenersExceededWarning',
    });

    listeners.get('warning')!(warning);

    expect(logged(logger.warn)).toContain(
      'Memory leak warning: Too many event listeners detected'
    );
  });

  it('logs a memory line every minute', () => {
    jest.advanceTimersByTime(60_000);

    expect(logger.info).toHaveBeenCalledWith(
      '[memory]',
      expect.objectContaining({ rssMb: expect.any(Number) })
    );
  });

  it('warns once when system memory runs high, and again only after it recovers', () => {
    const total = jest.spyOn(os, 'totalmem').mockReturnValue(100);
    const free = jest.spyOn(os, 'freemem').mockReturnValue(5);
    try {
      jest.advanceTimersByTime(300_000);
      jest.advanceTimersByTime(300_000);
      const high = logged(logger.warn).filter((line) =>
        line.startsWith('High memory usage detected')
      );
      expect(high).toEqual(['High memory usage detected: 95.00%']);

      free.mockReturnValue(90);
      jest.advanceTimersByTime(300_000);
      free.mockReturnValue(5);
      jest.advanceTimersByTime(300_000);
      expect(
        logged(logger.warn).filter((line) =>
          line.startsWith('High memory usage detected')
        )
      ).toHaveLength(2);
    } finally {
      total.mockRestore();
      free.mockRestore();
    }
  });
});

describe('startServer and shutdownTransportsAndDb', () => {
  const savedHost = process.env.HARBOR_LISTEN_HOST;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (savedHost === undefined) delete process.env.HARBOR_LISTEN_HOST;
    else process.env.HARBOR_LISTEN_HOST = savedHost;
  });

  function listening(server: Server): Promise<void> {
    return new Promise((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
  }

  it('checks the database, listens on the given host, and shuts down in order', async () => {
    process.env.HARBOR_LISTEN_HOST = '127.0.0.1';
    queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    disconnect.mockResolvedValue(undefined);
    const server = createServer((_req, res) => res.end('ok'));

    await startServer(server, 0);
    await listening(server);

    const address = server.address();
    expect(typeof address === 'object' && address?.address).toBe('127.0.0.1');
    expect(logged(logger.info)).toContain(
      'Database connection established successfully'
    );

    await shutdownTransportsAndDb(server);

    expect(server.listening).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(logged(logger.info)).toContain('Database connections closed');
  });

  it('starts without the database after three failed checks', async () => {
    jest.useFakeTimers();
    delete process.env.HARBOR_LISTEN_HOST;
    queryRaw.mockRejectedValue(new Error('connection refused'));
    const server = createServer();
    try {
      const started = startServer(server, 0);
      await jest.advanceTimersByTimeAsync(5_000);
      await started;
    } finally {
      jest.useRealTimers();
    }
    await listening(server);

    expect(queryRaw).toHaveBeenCalledTimes(3);
    expect(logged(logger.error)).toContain(
      'All database connection attempts failed. Server will start without DB connection.'
    );

    disconnect.mockRejectedValue(new Error('already closed'));
    await shutdownTransportsAndDb(server);
    expect(logged(logger.error)).toContain(
      'Error closing database connections: {}'
    );
  });

  it('reports a close error and still disconnects', async () => {
    const server = createServer();
    disconnect.mockResolvedValue(undefined);

    // Never listened: close reports ERR_SERVER_NOT_RUNNING.
    await shutdownTransportsAndDb(server);

    expect(logger.warn).toHaveBeenCalledWith(
      'HTTP server close reported an error:',
      expect.objectContaining({ message: 'Server is not running.' })
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
