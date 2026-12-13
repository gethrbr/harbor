// First look's setup rows from the desktop app's doctor report: each part ok,
// amber with one way out, or grey for information. Never doctor's raw words.
import { describe, expect, it } from "vitest";

import type { AgentId } from "@/lib/api/knowledge-contract";

import {
  connectedAgents,
  nodeIsNewEnough,
  setupRows,
  setupSummary,
  sharedFixes,
  type SetupReport,
  type SetupRow,
} from "./setup-checks";

const report = (over: Partial<SetupReport> = {}): SetupReport => ({
  cli: { found: true, version: "0.7.7" },
  node: "22.12.0",
  checks: [
    { label: "Version", state: "ok", detail: "0.7.7" },
    { label: "Local app", state: "ok", detail: "answering" },
    { label: "Hooks", state: "ok", detail: "installed" },
    { label: "Codex", state: "ok", detail: "7 hooks" },
  ],
  error: null,
  ...over,
});

describe("setup rows", () => {
  it("lists Harbor's parts, then only the agents doctor found", () => {
    const rows = setupRows(report());
    expect(rows.map((r) => r.id)).toEqual([
      "cli",
      "node",
      "local",
      "claude",
      "codex",
    ]);
    expect(rows.every((r) => r.state === "ok")).toBe(true);
    expect(connectedAgents(rows)).toEqual(["claude", "codex"]);
  });

  it("turns each problem into plain words and one line to run", () => {
    const rows = setupRows(
      report({
        node: "20.11.0",
        checks: [
          {
            label: "Version",
            state: "warn",
            detail: "0.7.7 - 0.8.0 is available",
            fix: "npm i -g harborloop@latest",
          },
          {
            label: "Local app",
            state: "fail",
            detail: "nothing answers",
            fix: "harbor local",
          },
          {
            label: "Hooks",
            state: "warn",
            detail: "stale",
            fix: "harbor update",
          },
          {
            label: "Codex",
            state: "fail",
            detail: "NONE trusted",
            fix: "harbor init  (stamps the trust hashes `codex` reports)",
          },
          { label: "VS Code", state: "warn", detail: "odd" },
          {
            label: "Gemini CLI",
            state: "warn",
            detail:
              "installed on this machine, but not configured: its sessions get nothing",
            fix: "harbor init",
          },
        ],
      }),
    );
    const by = new Map(rows.map((r) => [r.id, r]));
    expect(by.get("cli")).toMatchObject({
      state: "warn",
      canUpdate: true,
      command: "harbor update",
    });
    expect(by.get("node")).toMatchObject({ state: "warn" });
    expect(by.get("local")).toMatchObject({
      state: "warn",
      command: "harbor local",
    });
    expect(by.get("claude")).toMatchObject({ state: "warn", canUpdate: true });
    expect(by.get("codex")).toMatchObject({
      state: "warn",
      command: "harbor init",
    });
    expect(by.get("copilot")).toMatchObject({
      state: "warn",
      command: "harbor doctor",
    });
    expect(by.get("gemini")).toMatchObject({
      state: "warn",
      command: "harbor init",
    });
    expect(connectedAgents(rows)).toEqual([]);
    // doctor's own words never reach the page.
    expect(rows.map((r) => r.sub).join(" ")).not.toMatch(
      /NONE trusted|stale|odd/,
    );
  });

  it("with no report, says why under Your agents", () => {
    const rows = setupRows(
      report({
        cli: { found: false, version: null },
        node: null,
        checks: null,
        error: "No harbor command.",
      }),
    );
    expect(rows.find((r) => r.id === "cli")).toMatchObject({
      state: "warn",
      command: "npm install -g harborloop",
    });
    expect(rows.find((r) => r.id === "node")?.sub).toMatch(/^Not found/);
    expect(rows.at(-1)).toMatchObject({
      id: "agents",
      state: "info",
      sub: "No harbor command.",
    });
  });

  it("knows which Node is new enough", () => {
    expect(nodeIsNewEnough("22.12.0")).toBe(true);
    expect(nodeIsNewEnough("23.0.1")).toBe(true);
    expect(nodeIsNewEnough("22.11.9")).toBe(false);
    expect(nodeIsNewEnough("20.19.0")).toBe(false);
  });

  it("sums up what needs you", () => {
    expect(setupSummary(0)).toBe("Everything is ready.");
    expect(setupSummary(1)).toBe(
      "1 thing needs you. Harbor still reads this computer without it.",
    );
    expect(setupSummary(2)).toBe(
      "2 things need you. Harbor still reads this computer without them.",
    );
  });
});

describe("sharedFixes", () => {
  const warn = (agent: AgentId, command: string): SetupRow => ({
    id: agent,
    group: "agents",
    agent,
    title: agent,
    state: "warn",
    sub: "",
    command,
  });

  it("shows a line several agents share once, under the last of them", () => {
    const shared = sharedFixes([
      warn("claude", "harbor init"),
      warn("codex", "harbor init"),
      warn("cursor", "harbor init"),
      warn("gemini", "harbor doctor"),
    ]);
    expect(shared.get("claude")).toBe(0);
    expect(shared.get("codex")).toBe(0);
    expect(shared.get("cursor")).toBe(3);
    expect(shared.has("gemini")).toBe(false);
  });
});
