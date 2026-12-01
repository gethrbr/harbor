import { describe, expect, it } from "vitest";

import {
  EMPTY_MATCHER_DRAFT,
  buildMatcher,
  draftFromMatcher,
  matcherDiffers,
  matcherDraftError,
  splitTokens,
  type CommandMatcher,
  type FileMatcher,
  type MatcherDraft,
  type McpMatcher,
} from "./guardrails";

const draft = (patch: Partial<MatcherDraft>): MatcherDraft => ({
  ...EMPTY_MATCHER_DRAFT,
  ...patch,
});

describe("buildMatcher - the command family", () => {
  it("authors git-checkout-paths, which the form could not express", () => {
    const matcher = buildMatcher(
      draft({
        program: "git",
        argv: "checkout",
        afterToken: "--",
        minPositional: "1",
      }),
    ) as CommandMatcher;

    expect(matcher).toEqual({
      id: expect.stringMatching(/^git-checkout-[0-9a-z]{7}$/),
      program: "git",
      argv: ["checkout"],
      afterToken: "--",
      minPositional: 1,
    });
  });

  it("authors the any-of and none-of flag predicates", () => {
    const matcher = buildMatcher(
      draft({ program: "git", argv: "push", anyFlags: "--force -f" }),
    ) as CommandMatcher;
    expect(matcher.anyFlags).toEqual(["--force", "-f"]);

    const migrate = buildMatcher(
      draft({
        program: "prisma",
        argv: "migrate dev",
        notFlags: "--create-only",
      }),
    ) as CommandMatcher;
    expect(migrate.notFlags).toEqual(["--create-only"]);
  });

  it("keeps a zero path count and omits an empty one", () => {
    expect(
      (
        buildMatcher(
          draft({ program: "rm", minPositional: "0" }),
        ) as CommandMatcher
      ).minPositional,
    ).toBe(0);
    expect(
      buildMatcher(draft({ program: "rm", minPositional: "" })),
    ).not.toHaveProperty("minPositional");
  });

  it("omits every predicate nobody filled in, rather than sending empty arrays", () => {
    const matcher = buildMatcher(
      draft({ program: "terraform", argv: "apply" }),
    );
    expect(Object.keys(matcher).sort()).toEqual(["argv", "id", "program"]);
  });

  it("carries no file predicate, even when the draft has one typed into it", () => {
    const matcher = buildMatcher(
      draft({ program: "rm", pathGlob: "**/.env", tool: "Write" }),
    );
    expect(matcher).not.toHaveProperty("pathGlob");
    expect(matcher).not.toHaveProperty("tool");
  });
});

describe("buildMatcher - the file family", () => {
  it("authors a rule the page could previously only read", () => {
    const matcher = buildMatcher(
      draft({
        kind: "file",
        tool: "Write",
        pathGlob: "**/.env **/.env.*",
        notPathGlob: "**/.env.example",
      }),
    ) as FileMatcher;

    expect(matcher).toEqual({
      id: expect.stringMatching(/^write-env-[0-9a-z]{7}$/),
      tool: "Write",
      pathGlob: ["**/.env", "**/.env.*"],
      notPathGlob: ["**/.env.example"],
    });
  });

  it("omits the tool when either one counts", () => {
    expect(
      buildMatcher(
        draft({ kind: "file", pathGlob: "**/migrations/*/migration.sql" }),
      ),
    ).not.toHaveProperty("tool");
  });

  it("carries no command predicate, even when the draft has one typed into it", () => {
    const matcher = buildMatcher(
      draft({
        kind: "file",
        pathGlob: "**/.env",
        program: "rm",
        afterToken: "--",
      }),
    );
    expect(matcher).not.toHaveProperty("program");
    expect(matcher).not.toHaveProperty("afterToken");
  });
});

/**
 * The third family, an MCP tool call. The server's
 * arm is `.strict()` like the other two, so a key from another family here is a
 * 400 at best and a rule two hook families claim at worst.
 */
describe("buildMatcher - the MCP family", () => {
  it("authors a tool rule, with the server and the SQL predicate when asked", () => {
    const matcher = buildMatcher(
      draft({
        kind: "mcp",
        mcpTool: " execute_sql ",
        mcpServer: "supabase",
        writesSql: true,
      }),
    ) as McpMatcher;
    expect(matcher).toEqual({
      id: expect.stringMatching(/^mcp-execute-sql-[0-9a-z]{7}$/),
      mcpTool: "execute_sql",
      mcpServer: "supabase",
      writesSql: true,
    });
  });

  it("carries no other family's predicate, even when the draft has one typed in", () => {
    const matcher = buildMatcher(
      draft({
        kind: "mcp",
        mcpTool: "merge_pull_request",
        program: "gh",
        pathGlob: "**/.env",
        buckets: ["source"],
      }),
    );
    expect(matcher).toEqual({
      id: expect.any(String),
      mcpTool: "merge_pull_request",
    });
  });

  it("round-trips through the form unchanged", () => {
    const saved: McpMatcher = {
      id: "mcp-sql-write",
      mcpTool: "execute_sql",
      writesSql: true,
    };
    expect(buildMatcher(draftFromMatcher(saved), saved.id)).toEqual(saved);
    expect(matcherDiffers(draftFromMatcher(saved), saved)).toBe(false);
  });

  it.each([
    ["no tool", { mcpTool: "" }, /needs the tool's name/],
    ["a pattern for a tool", { mcpTool: "merge.*" }, /letters, digits/],
    [
      "a pattern for a server",
      { mcpTool: "x", mcpServer: "g h" },
      /letters, digits/,
    ],
  ])("refuses %s, in words", (_label, patch, message) => {
    expect(matcherDraftError(draft({ kind: "mcp", ...patch }))).toMatch(
      message,
    );
  });

  it("accepts a plain tool name", () => {
    expect(
      matcherDraftError(draft({ kind: "mcp", mcpTool: "merge_pull_request" })),
    ).toBeNull();
  });
});

describe("buildMatcher - one rule, one id", () => {
  const push = (patch: Partial<MatcherDraft>): string =>
    buildMatcher(draft({ program: "git", argv: "push", ...patch })).id;

  it("gives two rules on the same command different ids", () => {
    expect(push({ flags: "--force" })).not.toBe(push({ flags: "--no-verify" }));
  });

  it("separates rules that differ in any one predicate", () => {
    const base = push({});
    const ids = [
      base,
      push({ flags: "--force" }),
      push({ anyFlags: "--force" }),
      push({ notFlags: "--force" }),
      push({ afterToken: "--" }),
      push({ minPositional: "1" }),
      push({ buckets: ["source"] }),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is stable for the same draft", () => {
    expect(push({ flags: "--force", minPositional: "2" })).toBe(
      push({ flags: "--force", minPositional: "2" }),
    );
  });

  it("leaves a plain rule its readable id", () => {
    expect(
      buildMatcher(draft({ program: "terraform", argv: "apply" })).id,
    ).toBe("terraform-apply");
    expect(buildMatcher(draft({ program: "rm" })).id).toBe("rm-any");
  });

  it("separates file rules whose globs slug to the same word", () => {
    const file = (patch: Partial<MatcherDraft>): string =>
      buildMatcher(draft({ kind: "file", ...patch })).id;

    const ids = [
      file({ pathGlob: "**/.env" }),
      file({ pathGlob: "**/.env.*" }),
      file({ pathGlob: "**/.env **/.env.*" }),
      file({ pathGlob: "**/.env", notPathGlob: "**/.env.example" }),
      file({ pathGlob: "**/.env", tool: "Edit" }),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  /** The server's bound on `matcher.id`, and on `GuardrailFire.candidateKey`. */
  it("stays inside the 120 characters the server takes", () => {
    const id = buildMatcher(
      draft({
        program: "a".repeat(200),
        argv: "b".repeat(200),
        flags: "--c",
      }),
    ).id;
    expect(id.length).toBeLessThanOrEqual(120);
  });
});

describe("buildMatcher - the id", () => {
  it("keeps the id it was given, whatever the fields now say", () => {
    const matcher = buildMatcher(
      draft({ program: "kubectl", argv: "delete" }),
      "rm-recursive",
    );
    expect(matcher.id).toBe("rm-recursive");
  });
});

describe("buildMatcher - clearing a field really clears it", () => {
  const stored: CommandMatcher = {
    id: "git-checkout-paths",
    program: "git",
    argv: ["checkout"],
    afterToken: "--",
    minPositional: 1,
    targetClass: ["source"],
  };

  it("drops a predicate the person emptied", () => {
    const loaded = draftFromMatcher(stored);
    const cleared = buildMatcher(
      { ...loaded, afterToken: "", minPositional: "" },
      stored.id,
    );
    expect(cleared).not.toHaveProperty("afterToken");
    expect(cleared).not.toHaveProperty("minPositional");
  });

  it("round-trips a matcher it did not touch", () => {
    expect(buildMatcher(draftFromMatcher(stored), stored.id)).toEqual(stored);
  });

  it("round-trips a file matcher too", () => {
    const file: FileMatcher = {
      id: "env-writes",
      tool: "Edit",
      pathGlob: ["**/.env"],
      notPathGlob: ["**/.env.example"],
      targetClass: ["home"],
    };
    expect(buildMatcher(draftFromMatcher(file), file.id)).toEqual(file);
  });
});

describe("matcherDraftError", () => {
  it("refuses a file rule with no path pattern", () => {
    expect(matcherDraftError(draft({ kind: "file" }))).toMatch(/every write/);
  });

  it("refuses a command rule with no program", () => {
    expect(matcherDraftError(draft({ argv: "checkout" }))).toMatch(
      /needs a program/,
    );
  });

  it("refuses a flag typed into the subcommand box", () => {
    expect(matcherDraftError(draft({ program: "kill", argv: "-9" }))).toMatch(
      /reads as a flag there/,
    );
    expect(
      matcherDraftError(draft({ program: "git", argv: "checkout --hard" })),
    ).toMatch(/could never fire/);
  });

  /** `--` is the one leading-dash token the hook treats as an operand. */
  it("still allows a bare -- as a subcommand token", () => {
    expect(
      matcherDraftError(draft({ program: "git", argv: "checkout --" })),
    ).toBeNull();
  });

  it("refuses a path count that is not a whole number in range", () => {
    expect(
      matcherDraftError(draft({ program: "git", minPositional: "two" })),
    ).toMatch(/whole number/);
    expect(
      matcherDraftError(draft({ program: "git", minPositional: "99" })),
    ).toMatch(/whole number/);
    expect(
      matcherDraftError(draft({ program: "git", minPositional: "0" })),
    ).toBeNull();
  });

  it("passes a draft the server would accept", () => {
    expect(
      matcherDraftError(
        draft({ program: "git", argv: "checkout", afterToken: "--" }),
      ),
    ).toBeNull();
    expect(
      matcherDraftError(draft({ kind: "file", pathGlob: "**/.env" })),
    ).toBeNull();
  });
});

describe("matcherDiffers", () => {
  const stored: CommandMatcher = {
    id: "git-checkout-paths",
    program: "git",
    argv: ["checkout"],
    afterToken: "--",
    minPositional: 1,
  };

  it("is false for a draft nobody changed", () => {
    expect(matcherDiffers(draftFromMatcher(stored), stored)).toBe(false);
  });

  it("is false for whitespace and punctuation the split normalises away", () => {
    const loaded = draftFromMatcher(stored);
    expect(matcherDiffers({ ...loaded, argv: "  checkout  " }, stored)).toBe(
      false,
    );
  });

  it.each([
    ["afterToken", { afterToken: "" }],
    ["minPositional", { minPositional: "2" }],
    ["anyFlags", { anyFlags: "--force" }],
    ["notFlags", { notFlags: "--dry-run" }],
    ["buckets", { buckets: ["source" as const] }],
  ])("is true when %s changes", (_name, patch) => {
    expect(
      matcherDiffers({ ...draftFromMatcher(stored), ...patch }, stored),
    ).toBe(true);
  });

  it("is false when there is nothing to compare against", () => {
    expect(matcherDiffers(draft({ program: "git" }), undefined)).toBe(false);
  });
});

describe("splitTokens", () => {
  it("takes a list however it was punctuated", () => {
    expect(splitTokens("--force, -f")).toEqual(["--force", "-f"]);
    expect(splitTokens("  a   b  ")).toEqual(["a", "b"]);
    expect(splitTokens("")).toEqual([]);
  });
});
