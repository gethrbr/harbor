import { describe, expect, it } from "vitest";

import type { GuardrailFire } from "@/lib/api/guardrails";

import { offListServers } from "./approved-servers";

function fire(
  program: string,
  mode: GuardrailFire["mode"],
  firedAt: string,
): GuardrailFire {
  return {
    id: `${program}-${firedAt}`,
    candidateKey: "mcp-approved-servers",
    guardrailId: "g1",
    mode,
    program,
    via: "mcp",
    targetClass: null,
    operandCount: 0,
    sessionId: "s1",
    userId: null,
    firedAt,
  };
}

describe("offListServers", () => {
  it("groups fires by server, splits stopped from counted, newest first", () => {
    const servers = offListServers(
      [
        fire("mcp.notion.com", "BLOCK", "2026-12-02T10:00:00.000Z"),
        fire(
          "claude-in-chrome (no config)",
          "OBSERVE",
          "2026-12-02T09:00:00.000Z",
        ),
        fire(
          "claude-in-chrome (no config)",
          "BLOCK",
          "2026-12-02T11:00:00.000Z",
        ),
      ],
      ["mcp.linear.app"],
    );
    expect(servers).toEqual([
      {
        name: "claude-in-chrome (no config)",
        stopped: 1,
        counted: 1,
        lastAt: "2026-12-02T11:00:00.000Z",
        approvable: true,
      },
      {
        name: "mcp.notion.com",
        stopped: 1,
        counted: 0,
        lastAt: "2026-12-02T10:00:00.000Z",
        approvable: true,
      },
    ]);
  });

  it("leaves out a server approved since, whatever its case", () => {
    const servers = offListServers(
      [fire("MCP.Notion.com", "BLOCK", "2026-12-02T10:00:00.000Z")],
      ["mcp.notion.com"],
    );
    expect(servers).toEqual([]);
  });

  it("shows an older Harbor's tool-named fire without an Approve", () => {
    const servers = offListServers(
      [
        fire(
          "mcp__notion__notion-get-self",
          "BLOCK",
          "2026-12-02T10:00:00.000Z",
        ),
        fire("MCP:list_charges", "BLOCK", "2026-12-02T10:00:00.000Z"),
      ],
      [],
    );
    expect(servers.map((server) => server.approvable)).toEqual([false, false]);
  });
});
