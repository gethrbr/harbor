import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderAt } from "@/components/km/test-kit";

import {
  USAGE_IN_APP_HINT,
  UsageCountSettings,
  usageLine,
  type UsageCount,
  type UsageReply,
} from "./usage-count";

const OFF: UsageCount = {
  enabled: false,
  asked: true,
  blockedBy: "off",
  envVariable: null,
  next: null,
  nextAt: null,
};

const ON: UsageCount = {
  ...OFF,
  enabled: true,
  blockedBy: null,
  next: { id: "id-1", sessionsHelped: 2 },
  nextAt: "2026-12-15T12:00:00.000Z",
};

/** Install a desktop bridge with only the calls a test names. */
function installBridge(calls: Record<string, unknown>): void {
  Object.defineProperty(window, "harbor", {
    value: {
      capabilities: async () => ["usageCount", "setUsageCount"],
      ...calls,
    },
    configurable: true,
    writable: true,
  });
}

function open(): void {
  renderAt("/settings/agents", [
    { path: "/settings/agents", element: <UsageCountSettings /> },
  ]);
}

const theSwitch = (): HTMLElement =>
  screen.getByRole("switch", { name: "Send an anonymous weekly count" });

afterEach(() => {
  Reflect.deleteProperty(window, "harbor");
});

describe("the usage count switch", () => {
  it("shows off by default, and turning it on runs harbor telemetry on through the app", async () => {
    const setUsageCount = vi.fn(
      async (on: boolean): Promise<UsageReply> => ({
        ok: true,
        usage: on ? ON : OFF,
      }),
    );
    installBridge({
      usageCount: async (): Promise<UsageReply> => ({ ok: true, usage: OFF }),
      setUsageCount,
    });
    open();

    await waitFor(() => expect(theSwitch()).not.toBeDisabled());
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("harbor telemetry on")).toBeInTheDocument();

    fireEvent.click(theSwitch());

    await waitFor(() =>
      expect(theSwitch()).toHaveAttribute("aria-checked", "true"),
    );
    expect(setUsageCount).toHaveBeenCalledWith(true);
    expect(screen.getByText("harbor telemetry off")).toBeInTheDocument();
  });

  it("turns it off again", async () => {
    const setUsageCount = vi.fn(
      async (): Promise<UsageReply> => ({ ok: true, usage: OFF }),
    );
    installBridge({
      usageCount: async (): Promise<UsageReply> => ({ ok: true, usage: ON }),
      setUsageCount,
    });
    open();

    await waitFor(() =>
      expect(theSwitch()).toHaveAttribute("aria-checked", "true"),
    );
    fireEvent.click(theSwitch());
    await waitFor(() =>
      expect(theSwitch()).toHaveAttribute("aria-checked", "false"),
    );
    expect(setUsageCount).toHaveBeenCalledWith(false);
  });

  it("is locked and says why when an env variable turns it off", async () => {
    installBridge({
      usageCount: async (): Promise<UsageReply> => ({
        ok: true,
        usage: { ...ON, blockedBy: "env", envVariable: "DO_NOT_TRACK" },
      }),
      setUsageCount: vi.fn(),
    });
    open();

    expect(
      await screen.findByText(/DO_NOT_TRACK is set, and that always wins/),
    ).toBeInTheDocument();
    expect(theSwitch()).toBeDisabled();
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
  });

  it("is off in a plain browser, which has no app to ask", () => {
    open();
    expect(theSwitch()).toBeDisabled();
    expect(USAGE_IN_APP_HINT).toMatch(/harbor telemetry/);
  });

  it("names every field it sends", () => {
    expect(usageLine(undefined)).toBe(
      "Once a week: a random id, the Harbor version and OS, which agents are connected, and how many sessions Harbor helped. Nothing else.",
    );
  });
});
