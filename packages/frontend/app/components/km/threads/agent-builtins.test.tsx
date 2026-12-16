import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  builtinsFor,
  builtinUse,
  quietCommand,
  usageAnswer,
} from "./agent-builtins";
import type { ThreadUsage } from "./model";
import { QuietCommandLine } from "./thread-view";

describe("which built-ins each agent gets", () => {
  it("gives Claude Code the ones its print mode runs, and Harbor's own answers", () => {
    expect(builtinsFor("claude").map((command) => command.name)).toEqual([
      "compact",
      "init",
      "code-review",
      "context",
      "usage",
      "model",
      "effort",
    ]);
  });

  it("gives Codex only what Harbor does itself, and an unchecked agent nothing", () => {
    expect(
      builtinsFor("codex").every((command) => command.runs !== "agent"),
    ).toBe(true);
    expect(builtinsFor("aider")).toEqual([]);
    expect(builtinsFor(null)).toEqual([]);
  });

  it("gives the other four what their headless runs take, and Harbor's answers where they record usage", () => {
    const names = (vendor: string): string[] =>
      builtinsFor(vendor).map((command) => command.name);
    expect(names("copilot")).toEqual(["context", "usage", "model", "effort"]);
    expect(names("gemini")).toEqual(["init", "context", "usage", "model"]);
    expect(names("opencode")).toEqual(["context", "usage", "model"]);
    expect(names("cursor")).toEqual(["model"]);
    for (const vendor of ["copilot", "opencode", "cursor"]) {
      expect(
        builtinsFor(vendor).every((command) => command.runs !== "agent"),
      ).toBe(true);
    }
    expect(builtinUse("gemini", "/init")?.command.runs).toBe("agent");
    expect(builtinUse("gemini", "/compress")).toBeNull();
    expect(builtinUse("cursor", "/usage")).toBeNull();
    expect(quietCommand("gemini", "/init")).toBeNull();
  });

  it("gives Antigravity its own commands, sent to it, and the context Harbor reads", () => {
    const names = builtinsFor("antigravity").map((command) => command.name);
    expect(names).toEqual([
      "goal",
      "plan",
      "compact",
      "grill-me",
      "learn",
      "browser",
      "teamwork",
      "boost",
      "swarm",
      "context",
      "model",
    ]);
    expect(
      builtinUse("antigravity", "/goal ship the report")?.command.runs,
    ).toBe("agent");
    expect(builtinUse("antigravity", "/usage")).toBeNull();
    expect(builtinUse("antigravity", "/schedule every day")).toBeNull();
    expect(quietCommand("antigravity", "/compact")).not.toBeNull();
  });
});

describe("reading a sent message", () => {
  it("finds the command by its name or other name, with the words after it", () => {
    expect(builtinUse("claude", "/compact keep the API notes")).toMatchObject({
      command: { name: "compact", runs: "agent" },
      words: "keep the API notes",
    });
    expect(builtinUse("claude", "/cost")?.command.name).toBe("usage");
    expect(builtinUse("claude", "/review 12")?.command.name).toBe(
      "code-review",
    );
  });

  it("leaves words for a command that takes none, other agents, and plain text to the agent", () => {
    expect(builtinUse("claude", "/usage please")).toBeNull();
    expect(builtinUse("codex", "/compact")).toBeNull();
    expect(builtinUse("claude", "compact the chat")).toBeNull();
    expect(builtinUse("claude", "/Users/me/a.ts is broken")).toBeNull();
  });

  it("shows only /compact as a quiet line, for Claude Code", () => {
    expect(quietCommand("claude", "/compact")).toEqual({
      doing: "Compacting the chat",
      done: "Compacted the chat",
    });
    expect(quietCommand("claude", "/init")).toBeNull();
    expect(quietCommand("codex", "/compact")).toBeNull();
  });
});

describe("Harbor's own answers", () => {
  it("says there is nothing yet without usage", () => {
    expect(usageAnswer("usage", null)).toMatch(/^No usage yet/);
    expect(usageAnswer("context", undefined)).toMatch(
      /^No context reading yet/,
    );
  });

  it("says the context without a known window plainly", () => {
    expect(
      usageAnswer("context", {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        models: [],
        estimatedCostUsd: null,
        pricesAsOf: "2026-12-01",
        turns: [],
        context: { used: 5_000, window: null, model: null },
      }),
    ).toBe("Context: 5K in use (the model's window is not known).");
  });

  it("never gives a dollar figure on a plan, gives its limits when known, and names an unknown figure an API price equivalent", () => {
    const used: ThreadUsage = {
      input: 0,
      output: 40_000,
      cacheRead: 1_200_000,
      cacheWrite: 0,
      models: [],
      estimatedCostUsd: 3.1,
      pricesAsOf: "2026-12-01",
      turns: [],
    };
    const now = new Date("2026-12-11T15:00:00").getTime();
    const limit = {
      label: "5-hour limit",
      usedPercent: 42,
      windowMinutes: 300,
      resetsAt: new Date("2026-12-11T18:10:00").toISOString(),
    };
    expect(
      usageAnswer(
        "usage",
        { ...used, billing: "subscription", limits: [limit] },
        now,
      ),
    ).toBe(
      "This chat used 1.2M in (1.2M cached), 40K out, on your plan: not billed per token. 5-hour limit: 42% used, resets 6:10 PM.",
    );
    expect(
      usageAnswer("usage", { ...used, billing: "subscription" }, now),
    ).toBe(
      "This chat used 1.2M in (1.2M cached), 40K out, on your plan: not billed per token.",
    );
    expect(usageAnswer("usage", { ...used, billing: "api" }, now)).toBe(
      "This chat used 1.2M in (1.2M cached), 40K out, about $3.10 at API prices (an estimate).",
    );
    expect(usageAnswer("usage", used, now)).toBe(
      "This chat used 1.2M in (1.2M cached), 40K out. API price equivalent: about $3.10, not money spent if the agent runs on a plan.",
    );
  });
});

describe("the quiet line", () => {
  it("says what it is doing, then what it did with the agent's words, never as your message", () => {
    const quiet = { doing: "Compacting the chat", done: "Compacted the chat" };
    const { rerender } = render(
      <QuietCommandLine
        quiet={quiet}
        typed="/compact"
        running
        failed={false}
        said=""
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Compacting the chat…/compact",
    );
    rerender(
      <QuietCommandLine
        quiet={quiet}
        typed="/compact"
        running={false}
        failed={false}
        said="Compacted. 42K tokens freed."
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Compacted the chat/compactCompacted. 42K tokens freed.",
    );
  });
});
