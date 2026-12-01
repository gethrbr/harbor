/**
 * Signing out forgets the account.
 *
 * The persisted query cache keeps the signed-in person's profile (email, name,
 * Spaces, preferences) and their workspace list in IndexedDB. Every
 * sign-out called the identity provider's `signOut` directly and left that copy behind, so the
 * next person on a shared browser could read it in devtools. Each call now goes
 * through `signOutForgettingAccount`, and the second test keeps a new one from
 * calling `signOut` around it.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

const idb = vi.hoisted(() => ({
  del: vi.fn<(key: string) => Promise<void>>(),
}));

vi.mock("idb-keyval", () => ({
  get: vi.fn(() => Promise.resolve(undefined)),
  set: vi.fn(() => Promise.resolve()),
  del: idb.del,
}));

import {
  queryClient,
  signOutForgettingAccount,
} from "@/lib/providers/query-client";

const APP_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const HELPER = path.join(APP_DIR, "lib/providers/query-client.tsx");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) {
      return [];
    }
    return [full];
  });
}

describe("signing out", () => {
  beforeEach(() => {
    idb.del.mockReset();
    idb.del.mockResolvedValue(undefined);
  });

  it("drops the cached account, in memory and in IndexedDB, before the identity provider signs out", async () => {
    queryClient.setQueryData(["user"], { email: "previous@example.com" });
    const order: string[] = [];
    idb.del.mockImplementation(() => {
      order.push("forget");
      return Promise.resolve();
    });
    const signOut = vi.fn(() => {
      order.push("signOut");
      expect(queryClient.getQueryData(["user"])).toBeUndefined();
      return Promise.resolve();
    });

    await signOutForgettingAccount(signOut, "/sign-in");

    expect(order).toEqual(["forget", "signOut"]);
    expect(signOut).toHaveBeenCalledWith({ redirectUrl: "/sign-in" });
  });

  it("still signs out when IndexedDB refuses the delete", async () => {
    idb.del.mockRejectedValue(new Error("blocked"));
    const signOut = vi.fn(() => Promise.resolve());

    await signOutForgettingAccount(signOut, "/sign-in");

    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("still signs out when the browser has no IndexedDB at all", async () => {
    idb.del.mockImplementation(() => {
      throw new ReferenceError("indexedDB is not defined");
    });
    const signOut = vi.fn(() => Promise.resolve());

    await signOutForgettingAccount(signOut, "/sign-in");

    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("is the only way the app calls the identity provider's signOut", () => {
    const offenders = sourceFiles(APP_DIR)
      .filter((file) => file !== HELPER)
      .filter((file) => /\bsignOut\(/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(APP_DIR, file));

    expect(offenders).toEqual([]);
  });
});
