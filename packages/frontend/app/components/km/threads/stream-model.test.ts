import { describe, expect, it } from "vitest";

import {
  activityLabel,
  clockText,
  segmentsOf,
  toolActivity,
  toolKind,
  toolSummary,
  toolVerb,
} from "./stream-model";
import type { LivePart } from "./use-thread-run";

const tool = (name: string, detail = ""): LivePart => ({
  kind: "tool",
  name,
  detail,
});
const text = (words: string): LivePart => ({ kind: "text", text: words });

describe("the working line's words", () => {
  it("says Thinking before anything came", () => {
    expect(activityLabel([])).toBe("Thinking");
  });

  it("names the latest tool, not the first", () => {
    const parts = [
      tool("Read", "/Users/me/harbor/app/thread-view.tsx"),
      tool("Bash", "npm test"),
    ];
    expect(activityLabel(parts)).toBe("Running npm test");
  });

  it("reads a file by its name, with no folders", () => {
    expect(
      activityLabel([tool("Read", "/Users/me/harbor/app/thread-view.tsx")]),
    ).toBe("Reading thread-view.tsx");
  });

  it("says Writing while words stream after a tool", () => {
    expect(activityLabel([tool("Bash", "ls"), text("Here is")])).toBe(
      "Writing",
    );
  });

  it("names a web page by its site", () => {
    expect(toolActivity("WebFetch", "https://www.react.dev/learn")).toBe(
      "Reading react.dev",
    );
  });

  it("keeps a long command to one short line", () => {
    const label = toolActivity("Bash", `npm run ${"x".repeat(80)}`);
    expect(label.length).toBeLessThanOrEqual(48);
    expect(label.endsWith("…")).toBe(true);
  });
});

describe("tool kinds", () => {
  it("reads the same kind from every agent's name for it", () => {
    expect(toolKind("Bash")).toBe("shell");
    expect(toolKind("Shell")).toBe("shell");
    expect(toolKind("run_shell_command")).toBe("shell");
    expect(toolKind("str_replace_editor")).toBe("edit");
    expect(toolKind("Grep")).toBe("search");
    expect(toolKind("mcp__linear__get_issue")).toBe("other");
  });

  it("speaks of a done tool in the past and the running one now", () => {
    expect(toolVerb("Bash", false)).toBe("Ran");
    expect(toolVerb("Bash", true)).toBe("Running");
    expect(toolVerb("get_issue", false)).toBe("get_issue");
  });
});

describe("a run of tools folded into one line", () => {
  const steps = (names: string[]) =>
    names.map((name, index) => ({ index, name, detail: "" }));

  it("counts one kind", () => {
    expect(
      toolSummary(steps(["Bash", "Bash", "Bash", "Bash", "Bash", "Bash"])),
    ).toBe("Ran 6 commands");
  });

  it("counts kinds in the order they came, the first with its capital", () => {
    expect(toolSummary(steps(["Bash", "Read", "Read", "Bash", "Edit"]))).toBe(
      "Ran 2 commands, read 2 files, edited 1 file",
    );
  });

  it("groups tools in a row, and starts a new group after words", () => {
    const segments = segmentsOf([
      tool("Read"),
      tool("Grep"),
      text("Found it."),
      tool("Edit"),
    ]);
    expect(segments.map((segment) => segment.kind)).toEqual([
      "tools",
      "text",
      "tools",
    ]);
    const first = segments[0];
    expect(first.kind === "tools" && first.steps.length).toBe(2);
  });
});

describe("the clock", () => {
  it("reads as a clock does", () => {
    expect(clockText(0)).toBe("0:00");
    expect(clockText(12_400)).toBe("0:12");
    expect(clockText(102_000)).toBe("1:42");
    expect(clockText(3_725_000)).toBe("1:02:05");
  });
});
