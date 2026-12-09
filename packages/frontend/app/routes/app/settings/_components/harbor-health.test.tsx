import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HEALTH_IN_APP_HINT,
  healthProblems,
  healthSummary,
} from "@/components/km/doctor-health";
import type { SetupReport } from "@/components/km/setup-checks";
import { renderAt } from "@/components/km/test-kit";
import { RESTART_HARBOR } from "@/lib/desktop-ipc";

import { HarborHealth } from "./harbor-health";

const WORKING: SetupReport = {
  cli: { found: true, version: "0.7.7" },
  node: "22.12.0",
  checks: [
    { label: "Version", state: "ok", detail: "0.7.7 is the latest" },
    { label: "Local app", state: "ok", detail: "answering" },
    { label: "Hooks", state: "ok", detail: "installed" },
    { label: "Codex", state: "ok", detail: "7 hooks installed, 7 trusted" },
    // The app runs doctor outside any project: this line is not about the Mac.
    {
      label: "This repo",
      state: "fail",
      detail: "Harbor is off here",
      fix: "harbor bind",
    },
    { label: "Receipt", state: "unknown", detail: "not checked" },
  ],
  error: null,
};

const BROKEN: SetupReport = {
  ...WORKING,
  checks: [
    { label: "Local app", state: "ok", detail: "answering" },
    {
      label: "Codex",
      state: "warn",
      detail: "5 of 7 hooks installed",
      fix: "harbor init  (stamps the hooks again)",
    },
    {
      label: "Guardrails",
      state: "warn",
      detail: "2 rule(s) ask to enforce but nothing will be refused",
      fix: 'remove "toolGuard": false from ~/harbor-home/synced-origins.json',
    },
    {
      label: "Recall delivery",
      state: "fail",
      detail: "no session got rules in 7 days",
      fix: "harbor update (relinks the hooks)",
    },
  ],
};

/** Install a desktop bridge with only the calls a test names. */
function installBridge(calls: Record<string, unknown>): void {
  Object.defineProperty(window, "harbor", {
    value: calls,
    configurable: true,
    writable: true,
  });
}

function open(): void {
  renderAt("/settings/agents", [
    { path: "/settings/agents", element: <HarborHealth /> },
  ]);
}

const button = (): HTMLButtonElement =>
  screen.getByRole("button", { name: "Check again" });

afterEach(() => {
  Reflect.deleteProperty(window, "harbor");
});

describe("Is Harbor working, on Settings", () => {
  it("runs the desktop app's doctor on open and says Harbor is working", async () => {
    const doctor = vi.fn(async () => WORKING);
    installBridge({ doctor });
    open();
    expect(screen.getByRole("status").textContent).toBe(
      "Checking that Harbor is working",
    );
    await screen.findByText("Harbor is working");
    expect(doctor).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("counts what needs a look and lists each in plain words, with the line to run", async () => {
    installBridge({ doctor: async () => BROKEN });
    open();
    await screen.findByText("3 things need a look");
    const items = screen
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(items).toEqual([
      "Codex. Found, but not fully set up with Harbor, so it may not get your rules. Run harbor init in your terminal.",
      'Blocked commands. 2 rule(s) ask to enforce but nothing will be refused. To fix it: remove "toolGuard": false from ~/harbor-home/synced-origins.json.',
      "Rules reaching your agents. No session got rules in 7 days. Run harbor update in your terminal.",
    ]);
  });

  it("checks again when asked, and shows the new answer", async () => {
    const doctor = vi
      .fn<() => Promise<SetupReport>>()
      .mockResolvedValueOnce(BROKEN)
      .mockResolvedValueOnce(WORKING);
    installBridge({ doctor });
    open();
    await screen.findByText("3 things need a look");
    fireEvent.click(button());
    await screen.findByText("Harbor is working");
    expect(doctor).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("says why when the check itself could not run, never Electron's own line", async () => {
    const doctor = vi
      .fn<() => Promise<SetupReport>>()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'harbor:doctor': Error: No handler registered for 'harbor:doctor'",
        ),
      )
      .mockResolvedValueOnce({
        cli: { found: true, version: "0.7.7" },
        node: "22.12.0",
        checks: null,
        error:
          "Harbor could not check your agents: something broke. Run harbor doctor in your terminal to see why.",
      });
    installBridge({ doctor });
    open();
    await screen.findByText(RESTART_HARBOR);
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await screen.findByText("1 thing needs a look");
    expect(screen.getByRole("listitem").textContent).toBe(
      "Your agents. Harbor could not check your agents: something broke. Run harbor doctor in your terminal to see why.",
    );
  });

  it("stays in a plain browser, with its button off and the way out in words", () => {
    open();
    expect(screen.getByRole("status").textContent).toBe(HEALTH_IN_APP_HINT);
    expect(button().disabled).toBe(true);
  });

  it("says to restart in a desktop app whose main process is older than the check", async () => {
    const doctor = vi.fn(async () => WORKING);
    installBridge({ doctor, capabilities: async () => ["editors"] });
    open();
    await screen.findByText(RESTART_HARBOR);
    expect(button().disabled).toBe(true);
    expect(doctor).not.toHaveBeenCalled();
  });
});

describe("what needs a look", () => {
  it("is nothing for a working Mac, whatever doctor says about the folder it ran in", () => {
    expect(healthProblems(WORKING)).toEqual([]);
  });

  it("includes a missing harbor command and an old Node, which doctor cannot report", () => {
    const problems = healthProblems({
      cli: { found: false, version: null },
      node: "20.11.0",
      checks: null,
      error: "Harbor could not find the harbor command on this Mac.",
    });
    expect(problems.map((problem) => problem.id)).toEqual([
      "cli",
      "node",
      "agents",
    ]);
  });

  it("says each agent once, OpenCode too, though doctor has a line for it as well", () => {
    const problems = healthProblems({
      ...WORKING,
      checks: [
        ...(WORKING.checks ?? []),
        {
          label: "OpenCode",
          state: "warn",
          detail: "installed on this machine, but not configured",
          fix: "harbor init",
        },
      ],
    });
    expect(
      problems.filter((problem) => problem.title === "OpenCode"),
    ).toHaveLength(1);
  });

  it("says the count in words", () => {
    expect(healthSummary(0)).toBe("Harbor is working");
    expect(healthSummary(1)).toBe("1 thing needs a look");
    expect(healthSummary(4)).toBe("4 things need a look");
  });
});
