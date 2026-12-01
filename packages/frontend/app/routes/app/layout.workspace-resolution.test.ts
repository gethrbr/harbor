import { beforeEach, describe, expect, it, vi } from "vitest";

import type { User, Workspace } from "@/lib/types/interfaces";

vi.mock("react-router", () => ({
  redirect: (to: string) => ({ __redirect: to }),
}));

import { processLoaderData } from "./layout-data";

const ws = (id: string, name: string) => ({ id, name }) as unknown as Workspace;

const userWithPreference = (lastWorkspaceId?: string) =>
  ({
    id: "u1",
    preferences: lastWorkspaceId ? { lastWorkspaceId } : {},
  }) as unknown as User;

const ALPHA = ws("w-alpha", "Alpha");
const BETA = ws("w-beta", "Beta");

describe("processLoaderData: which workspace this tab boots into", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("uses the stored preference when this tab has no pin (a brand-new tab)", async () => {
    const result = await processLoaderData(userWithPreference("w-beta"), [
      ALPHA,
      BETA,
    ]);
    expect(result).toMatchObject({ activeWorkspace: BETA });
  });

  it("KEEPS this tab's workspace when another client moved the preference", async () => {
    // This tab is on Alpha…
    await processLoaderData(userWithPreference("w-alpha"), [ALPHA, BETA]);
    // …and another tab switches the shared preference to Beta.
    const result = await processLoaderData(userWithPreference("w-beta"), [
      ALPHA,
      BETA,
    ]);
    expect(result).toMatchObject({ activeWorkspace: ALPHA });
  });

  it("adopts the resolved workspace as this tab's pin", async () => {
    await processLoaderData(userWithPreference("w-beta"), [ALPHA, BETA]);
    expect(sessionStorage.getItem("harbor.activeWorkspaceId")).toBe("w-beta");
  });

  it("falls through to the preference when the pin names a workspace the user has left", async () => {
    sessionStorage.setItem("harbor.activeWorkspaceId", "w-gone");
    const result = await processLoaderData(userWithPreference("w-beta"), [
      ALPHA,
      BETA,
    ]);
    expect(result).toMatchObject({ activeWorkspace: BETA });
  });

  it("falls back to the first workspace when neither pin nor preference resolves", async () => {
    const result = await processLoaderData(userWithPreference(), [ALPHA, BETA]);
    expect(result).toMatchObject({ activeWorkspace: ALPHA });
  });

  it("redirects to onboarding when there are no workspaces", async () => {
    const result = await processLoaderData(userWithPreference(), []);
    expect(result).toMatchObject({ __redirect: "/onboarding" });
  });
});
