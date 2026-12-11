/**
 * The whole `/v1` API on the test database, signed in as a person of its own.
 *
 * `signedInApp()` builds the app the way `app.ts` does (the security headers,
 * the local front door, body parsing, every router, the error handler), seeds
 * one person, their workspace and its General Space, and signs a runner token
 * for them, the credential the CLI holds. Each call seeds a new person, so
 * files never see each other's rows.
 *
 * The data folder is a scratch directory for the test file, so nothing reaches
 * the real home folder. Call `close()` in `afterAll`.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { onLoopback, closed } from './loopback';

export const TEST_JWT_SECRET = 'signed-in-app-test-secret';

export interface SignedInApp {
  server: Server;
  userId: string;
  workspaceId: string;
  /** The General Space every workspace starts with. */
  spaceId: string;
  /** `Bearer <runner token>` for this person. */
  auth: string;
  get(path: string): request.Test;
  post(path: string, body?: object): request.Test;
  patch(path: string, body?: object): request.Test;
  put(path: string, body?: object): request.Test;
  del(path: string, body?: object): request.Test;
  close(): Promise<void>;
}

function runnerToken(userId: string, email: string): string {
  return `Bearer ${jwt.sign(
    { sub: userId, email, type: 'runner', jti: randomUUID() },
    TEST_JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' }
  )}`;
}

async function seedPerson(label: string): Promise<{
  userId: string;
  workspaceId: string;
  spaceId: string;
  auth: string;
}> {
  const { prisma } = await import('@/lib/utils/db');
  const email = `${label}-${randomUUID()}@example.test`;
  const user = await prisma.user.create({
    data: { email, name: `Person ${label}` },
  });
  const workspace = await prisma.workspace.create({
    data: {
      name: `${label} workspace`,
      ownerId: user.id,
      spaces: { create: { name: 'General' } },
    },
    include: { spaces: true },
  });
  return {
    userId: user.id,
    workspaceId: workspace.id,
    spaceId: workspace.spaces[0].id,
    auth: runnerToken(user.id, email),
  };
}

export async function signedInApp(label = 'tester'): Promise<SignedInApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'harbor-signed-in-app-'));
  const saved = {
    JWT_SECRET: process.env.JWT_SECRET,
    HARBOR_HOME: process.env.HARBOR_HOME,
    HARBOR_DATA_DIR: process.env.HARBOR_DATA_DIR,
  };
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  process.env.HARBOR_HOME = join(dataDir, '.harbor');
  process.env.HARBOR_DATA_DIR = join(dataDir, '.harbor', 'data');

  const { setupSecurityMiddleware, setupBodyParsing, setupUtilityMiddleware } =
    await import('@/lib/utils/middleware');
  const { createApiRouter } = await import('@/routes');
  const { errorHandler, notFound } = await import('@/middleware/error-handler');

  const app = express();
  app.set('trust proxy', 1);
  setupSecurityMiddleware(app);
  setupBodyParsing(app);
  setupUtilityMiddleware(app);
  app.use('/v1', createApiRouter());
  app.use(notFound);
  app.use(errorHandler);

  const server = await onLoopback(app);
  const person = await seedPerson(label);

  const send = (test: request.Test, body?: object): request.Test =>
    body === undefined ? test : test.send(body);

  return {
    server,
    ...person,
    get: (path) => request(server).get(path).set('Authorization', person.auth),
    post: (path, body) =>
      send(request(server).post(path).set('Authorization', person.auth), body),
    patch: (path, body) =>
      send(request(server).patch(path).set('Authorization', person.auth), body),
    put: (path, body) =>
      send(request(server).put(path).set('Authorization', person.auth), body),
    del: (path, body) =>
      send(
        request(server).delete(path).set('Authorization', person.auth),
        body
      ),
    close: async () => {
      await closed(server);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
