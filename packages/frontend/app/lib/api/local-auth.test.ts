// Signed out and unreachable are different answers: only the server saying
// there is no session is a sign-out.
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  get: null as unknown as () => Promise<{ data: unknown }>,
}));
vi.mock("./axios", () => ({ default: { get: () => hoisted.get() } }));

import { getLocalSessionUser, LocalServerUnreachableError } from "./local-auth";

function refusedWith(status: number): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError("refused", "ERR_BAD_RESPONSE", config, null, {
    status,
    statusText: "",
    data: {},
    headers: {},
    config,
  });
}

describe("the local session user", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is the user the server answers with", async () => {
    const me = { id: "u_1", email: "me@example.com" };
    hoisted.get = async () => ({ data: me });
    await expect(getLocalSessionUser()).resolves.toEqual(me);
  });

  it("is null for a 401 or 403, and for an answer that is not a user", async () => {
    for (const status of [401, 403]) {
      hoisted.get = async () => {
        throw refusedWith(status);
      };
      await expect(getLocalSessionUser()).resolves.toBeNull();
    }
    hoisted.get = async () => ({ data: "<html>" });
    await expect(getLocalSessionUser()).resolves.toBeNull();
  });

  it("throws unreachable when the server does not answer or fails itself", async () => {
    hoisted.get = async () => {
      throw new AxiosError("Network Error", "ERR_NETWORK");
    };
    await expect(getLocalSessionUser()).rejects.toBeInstanceOf(
      LocalServerUnreachableError,
    );
    hoisted.get = async () => {
      throw refusedWith(502);
    };
    await expect(getLocalSessionUser()).rejects.toBeInstanceOf(
      LocalServerUnreachableError,
    );
  });
});
