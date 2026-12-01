import { describe, expect, it } from "vitest";

import { cliEnforcesGuardrails, ENFORCING_CLI_VERSION } from "./guardrails";

describe("cliEnforcesGuardrails", () => {
  it("holds the floor at the first CLI version that enforces a refusal", () => {
    expect(ENFORCING_CLI_VERSION).toBe("0.4.0");
    expect(cliEnforcesGuardrails("0.4.0")).toBe(true);
  });

  // The version that was `latest` while the page said BLOCKING and nothing
  // anywhere was blocked.
  it("knows 0.3.0 refuses nothing", () => {
    expect(cliEnforcesGuardrails("0.3.0")).toBe(false);
    expect(cliEnforcesGuardrails("0.3.9")).toBe(false);
  });

  it("reads later versions as enforcing", () => {
    expect(cliEnforcesGuardrails("0.4.2")).toBe(true);
    expect(cliEnforcesGuardrails("0.5.0")).toBe(true);
    expect(cliEnforcesGuardrails("1.0.0")).toBe(true);
    expect(cliEnforcesGuardrails("0.10.0")).toBe(true);
  });

  it("tolerates a leading v, because a report is not a contract", () => {
    expect(cliEnforcesGuardrails("v0.4.2")).toBe(true);
    expect(cliEnforcesGuardrails(" 0.4.2 ")).toBe(true);
  });

  it("does not let a prerelease of the floor count as the floor", () => {
    expect(cliEnforcesGuardrails("0.4.0-rc.1")).toBe(false);
    // Past the floor, a prerelease is still past it.
    expect(cliEnforcesGuardrails("0.5.0-beta.2")).toBe(true);
  });

  it("answers `unknown` rather than `fine` for a machine it cannot read", () => {
    expect(cliEnforcesGuardrails(null)).toBeNull();
    expect(cliEnforcesGuardrails("")).toBeNull();
    expect(cliEnforcesGuardrails("nightly")).toBeNull();
    expect(cliEnforcesGuardrails("0.4")).toBeNull();
  });
});
