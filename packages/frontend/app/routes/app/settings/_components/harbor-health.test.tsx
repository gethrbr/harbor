import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalAgentsSettings } from "@/components/account/local-agents-settings";
import {
  agentSetupWords,
  HEALTH_IN_APP_HINT,
  healthProblems,
  healthReport,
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

/** A hook path doctor says every agent shares, as on the founder's dev rig (12-13). */
const STALE = {
  state: "warn" as const,
  detail:
    "installed from /Users/me/dev-home/bin: not where this CLI installs them",
  fix: "harbor init  (re-points them at the hooks folder)",
};

/** The founder's screenshot of 12-13: ten rows, six of them one fix. */
const TEN_ROWS: SetupReport = {
  ...WORKING,
  checks: [
    { label: "Version", state: "ok", detail: "0.8.7" },
    { label: "Local app", state: "ok", detail: "answering" },
    {
      label: "MCP target",
      state: "warn",
      detail:
        "http://localhost:4100/mcp from ~/.claude.json (user), but recall reads http://localhost:4220/v1",
      fix: "harbor init",
    },
    {
      label: "Other Harbor",
      state: "warn",
      detail:
        'in the last 1 day, 19 saves and 6 searches went to "harbor" (http://localhost:4100/mcp, from ~/.claude.json (user)), the latest 2 minutes ago. That is not this Harbor (http://localhost:4220/mcp), so what was saved there never comes back in recall here.',
      fix: 'remove the "harbor" MCP entry, or point it at http://localhost:4220/mcp',
    },
    { label: "Hooks", ...STALE },
    { label: "Codex", ...STALE },
    { label: "Cursor", ...STALE },
    { label: "Copilot", ...STALE },
    { label: "Gemini CLI", ...STALE },
    { label: "OpenCode", ...STALE },
    {
      label: "Fit",
      state: "warn",
      detail: "avg bundle 4.1   2033 of 2041 (100%) served atoms went uncited",
    },
    {
      label: "Recall delivery",
      state: "warn",
      detail:
        "719 of 721 (100%) healthy over 721 prompts: 215 served context · request-failed×1, no-origin×1",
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

  it("counts what needs a look and lists each as a bold phrase, a line of why, and the fix", async () => {
    installBridge({ doctor: async () => BROKEN });
    open();
    await screen.findByText("3 things need a look");
    const items = screen
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(items).toEqual([
      "Codex is not fully set upCodex may not get your rules.Runharbor init",
      'Blocked commands2 rule(s) ask to enforce but nothing will be refused. To fix it: remove "toolGuard": false from ~/harbor-home/synced-origins.json.',
      "Rules reaching your agentsNo session got rules in 7 days.Runharbor update",
    ]);
    expect(
      screen.getAllByRole("button", { name: /^Copy harbor / }),
    ).toHaveLength(2);
  });

  it("turns the founder's ten rows into the two that need him, and a quiet Usage line", async () => {
    installBridge({ doctor: async () => TEN_ROWS });
    open();
    await screen.findByText("2 things need a look");
    const items = screen
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(items).toEqual([
      "6 agents are not fully set upClaude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode may not get your rules.Runharbor init",
      "Your agents use another HarborYour agents' Harbor tools point at a different Harbor (localhost:4100), so what they save does not show up here.Runharbor init",
    ]);
    const card = screen.getByRole("region", { name: "Is Harbor working" });
    expect(card.textContent).toContain(
      "Usage: Your agents said they used 8 of the 2,041 rules Harbor sent into your chats. 2 of your last 721 messages went to an agent without Harbor's rules, because Harbor could not be reached at that moment.",
    );
    expect(card.textContent).not.toMatch(/Http|—/);
  });

  it("is one line with the time of the check when nothing needs you", async () => {
    installBridge({ doctor: async () => WORKING });
    open();
    await screen.findByText("Harbor is working");
    expect(screen.getByText(/^Checked at \d{1,2}:\d{2}\s[AP]M$/)).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("says the same as Your agents about every agent", async () => {
    installBridge({ doctor: async () => TEN_ROWS });
    renderAt("/settings/agents", [
      {
        path: "/settings/agents",
        element: (
          <>
            <HarborHealth />
            <LocalAgentsSettings />
          </>
        ),
      },
    ]);
    await screen.findByText("2 things need a look");
    const yours = screen.getByRole("list", { name: "Your agents" });
    for (const name of [
      "Claude Code",
      "Codex",
      "Cursor",
      "Copilot",
      "Gemini CLI",
      "OpenCode",
    ]) {
      expect(yours.textContent).toContain(`${name}Needs harbor init`);
    }
    expect(yours.textContent).not.toContain("Set up");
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
      "Your agentsHarbor could not check your agents: something broke. Run harbor doctor in your terminal to see why.",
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
      problems.filter((problem) => problem.sub.includes("OpenCode")),
    ).toEqual([
      expect.objectContaining({ title: "OpenCode is not fully set up" }),
    ]);
  });

  it("lists Antigravity in Your agents, set up when doctor's line is ok", async () => {
    installBridge({
      doctor: async () => ({
        ...WORKING,
        checks: [
          ...(WORKING.checks ?? []),
          { label: "Antigravity", state: "ok", detail: "4 installed" },
        ],
      }),
    });
    renderAt("/settings/agents", [
      { path: "/settings/agents", element: <LocalAgentsSettings /> },
    ]);
    const yours = await screen.findByRole("list", { name: "Your agents" });
    await waitFor(() =>
      expect(yours.textContent).toContain("AntigravitySet up"),
    );
  });

  it("gives Antigravity the same fix row as any agent when its hooks are missing", () => {
    const missing = {
      ...WORKING,
      checks: [
        ...(WORKING.checks ?? []),
        {
          label: "Antigravity",
          state: "warn" as const,
          detail: "installed on this machine, but not configured",
          fix: "harbor init",
        },
      ],
    };
    expect(agentSetupWords(missing, "antigravity")).toBe("Needs harbor init");
    expect(agentSetupWords(WORKING, "antigravity")).toBe(
      "Not set up with Harbor",
    );
    expect(
      healthProblems(missing).filter((problem) =>
        problem.sub.includes("Antigravity"),
      ),
    ).toEqual([
      expect.objectContaining({
        title: "Antigravity is not fully set up",
        command: "harbor init",
      }),
    ]);
  });

  it("says doctor's usage numbers as what they mean, and does not count them", () => {
    const { problems, usage } = healthReport({
      ...WORKING,
      checks: [
        {
          label: "Fit",
          state: "warn",
          detail:
            "avg bundle 4.0   1616 of 1621 (100%) served atoms went uncited",
        },
        {
          label: "Recall delivery",
          state: "warn",
          detail:
            "577 of 578 (100%) healthy over 578 prompts: 169 served context · 352 empty bundles, most in gethrbr/harbor-cloud×265 · request-failed×1",
        },
      ],
    });
    expect(problems).toEqual([]);
    expect(usage).toEqual([
      "Your agents said they used 5 of the 1,621 rules Harbor sent into your chats.",
      "1 of your last 578 messages went to an agent without Harbor's rules, because Harbor could not be reached at that moment.",
    ]);
    for (const line of usage) {
      expect(line).not.toMatch(/atoms|bundle|×|request-failed/);
    }
  });

  it("still counts messages that keep going out without rules", () => {
    const [recall] = healthProblems({
      ...WORKING,
      checks: [
        {
          label: "Recall delivery",
          state: "warn",
          detail: "90 of 100 (90%) healthy over 100 prompts · timeout×10",
        },
      ],
    });
    expect(recall?.title).toBe("Rules reaching your agents");
    expect(recall?.sub).toContain("Check again after your next few chats.");
  });

  it("says another Harbor once, with its address in lowercase", () => {
    const problems = healthProblems(TEN_ROWS).filter(
      (problem) => problem.id === "another-harbor",
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]?.sub).toContain("(localhost:4100)");
    const onlyOther = healthProblems({
      ...WORKING,
      checks: (TEN_ROWS.checks ?? []).filter(
        (check) => check.label === "Other Harbor",
      ),
    });
    expect(onlyOther).toEqual([
      expect.objectContaining({
        id: "another-harbor",
        fix: 'remove the "harbor" MCP entry, or point it at http://localhost:4220/mcp',
      }),
    ]);
  });

  it("keeps an address doctor starts a line with in lowercase", () => {
    const [line] = healthProblems({
      ...WORKING,
      checks: [
        {
          label: "Endpoint",
          state: "warn",
          detail: "http://localhost:4220/v1 is slow",
        },
      ],
    });
    expect(line?.sub).toBe("http://localhost:4220/v1 is slow.");
  });

  it("gives Your agents the card's word for each agent", () => {
    expect(agentSetupWords(TEN_ROWS, "codex")).toBe("Needs harbor init");
    expect(agentSetupWords(WORKING, "codex")).toBe("Set up");
    expect(agentSetupWords(WORKING, "gemini")).toBe("Not set up with Harbor");
    expect(agentSetupWords({ ...WORKING, checks: null }, "codex")).toBeNull();
  });

  it("merges agents that share one fix into one row, and keeps another fix apart", () => {
    const problems = healthProblems({
      ...WORKING,
      checks: [
        { label: "Codex", state: "warn", detail: "x", fix: "harbor init" },
        { label: "Cursor", state: "warn", detail: "x", fix: "harbor init" },
        {
          label: "Hooks",
          state: "warn",
          detail: "installed hooks do not match this CLI",
          fix: "harbor update",
        },
      ],
    });
    expect(problems.map((problem) => problem.title)).toEqual([
      "Claude Code has an old link to Harbor",
      "2 agents are not fully set up",
    ]);
  });

  it("keeps doctor's words when its detail does not parse", () => {
    const [fit] = healthProblems({
      ...WORKING,
      checks: [{ label: "Fit", state: "warn", detail: "nothing to count" }],
    });
    expect(fit?.sub).toBe("Nothing to count.");
  });

  it("says the count in words", () => {
    expect(healthSummary(0)).toBe("Harbor is working");
    expect(healthSummary(1)).toBe("1 thing needs a look");
    expect(healthSummary(4)).toBe("4 things need a look");
  });
});
