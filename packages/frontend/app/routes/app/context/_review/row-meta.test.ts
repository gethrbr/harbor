import { describe, expect, it } from "vitest";

import {
  compactAge,
  leadSentence,
  metaLine,
  repoLabel,
  rulesFileLabel,
} from "./row-meta";

const NOW = new Date("2026-08-13T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("compactAge: four characters, and each unit hands over before it gets wide", () => {
  it("says `now` under a minute rather than `0m`", () => {
    expect(compactAge(ago(45 * SECOND), NOW)).toBe("now");
  });

  it("floors rather than rounds, so a row is never called older than it is", () => {
    // 59½ minutes is not an hour. Rounding here would print `1h` for a row
    // that is still inside its first hour.
    expect(compactAge(ago(59 * MINUTE + 30 * SECOND), NOW)).toBe("59m");
    expect(compactAge(ago(23 * HOUR + 59 * MINUTE), NOW)).toBe("23h");
  });

  it("rolls minutes → hours → days at the boundary", () => {
    expect(compactAge(ago(HOUR), NOW)).toBe("1h");
    expect(compactAge(ago(5 * HOUR), NOW)).toBe("5h");
    expect(compactAge(ago(DAY), NOW)).toBe("1d");
    expect(compactAge(ago(6 * DAY), NOW)).toBe("6d");
  });

  it("hands days over to weeks at 7, and weeks to months at ~4.3", () => {
    expect(compactAge(ago(7 * DAY), NOW)).toBe("1w");
    expect(compactAge(ago(20 * DAY), NOW)).toBe("2w");
    expect(compactAge(ago(31 * DAY), NOW)).toBe("1mo");
    expect(compactAge(ago(61 * DAY), NOW)).toBe("2mo");
  });

  it("hands months over to years at 12", () => {
    expect(compactAge(ago(300 * DAY), NOW)).toBe("9mo");
    expect(compactAge(ago(400 * DAY), NOW)).toBe("1y");
  });

  it("reads a clock skew as `now`, never as a negative age", () => {
    // The server stamps `createdAt`; the browser reads it. A few seconds of
    // skew must not render "-3m" on a row.
    expect(compactAge(new Date(NOW.getTime() + 3 * MINUTE), NOW)).toBe("now");
  });

  it("returns nothing for an unreadable date rather than guessing `now`", () => {
    // `metaLine` then drops the token, so the row says nothing about its age.
    // Printing "now" for a timestamp we could not parse is a silent lie.
    expect(compactAge("not-a-date", NOW)).toBe("");
    expect(metaLine(["Rule", compactAge("not-a-date", NOW)])).toBe("Rule");
  });

  it("takes a Date as readily as an ISO string", () => {
    expect(compactAge(new Date(NOW.getTime() - 2 * DAY), NOW)).toBe("2d");
  });
});

describe("metaLine", () => {
  it("joins with the separator the row already uses", () => {
    expect(metaLine(["Convention", "GitHub", "3 devs", "Platform", "2d"])).toBe(
      "Convention · GitHub · 3 devs · Platform · 2d",
    );
  });

  it("drops absent tokens instead of leaving a dangling separator", () => {
    // A draft has no contributor count and may have no Space; both arrive here
    // as null rather than as an empty string the caller had to guard.
    expect(metaLine(["Rule", null, undefined, "", "5d"])).toBe("Rule · 5d");
  });
});

describe("leadSentence", () => {
  // The row that produced the complaint. The body runs 600 characters; the
  // claim is over by 148, and everything after it is justification.
  const AI_SPEND =
    "Our AI spend is split across two providers by call type: completions are " +
    "mostly Anthropic, but ALL embeddings are OpenAI (`text-embedding-3-small`). " +
    "So reconciling `token_usage` against the Anthropic console can never " +
    "surface embedding spend.";

  it("leads with the first sentence of a long claim", () => {
    expect(leadSentence(AI_SPEND)).toBe(
      "Our AI spend is split across two providers by call type: completions are " +
        "mostly Anthropic, but ALL embeddings are OpenAI (`text-embedding-3-small`).",
    );
  });

  it("returns a short claim untouched: there is nothing to lead with", () => {
    expect(leadSentence("Deploys run from main only")).toBe(
      "Deploys run from main only",
    );
  });

  // A PREFIX, never a paraphrase: the expansion shows the full body, and the
  // whole redesign rests on those being one copy of the text rather than two.
  it("always returns a prefix of the original", () => {
    expect(AI_SPEND.startsWith(leadSentence(AI_SPEND))).toBe(true);
  });

  it("does not mistake an abbreviation for the end of a sentence", () => {
    const text =
      "Rate limits are per workspace, not per key, and they reset hourly, e.g. " +
      "a burst at 10:59 does not carry into the next window. That is why the " +
      "retry budget is measured against the hour boundary.";
    expect(leadSentence(text)).toBe(
      "Rate limits are per workspace, not per key, and they reset hourly, e.g. " +
        "a burst at 10:59 does not carry into the next window.",
    );
  });

  it("hands a break-less claim to CSS rather than cutting mid-word", () => {
    const runOn = "a".repeat(400);
    expect(leadSentence(runOn)).toBe(runOn);
  });

  it("ignores a period that lands too early to be a sentence", () => {
    const text =
      "The v2. endpoint is gone and every caller must move to v3 before the " +
      "next release train, which cuts on the first Monday of the month. " +
      "Nothing proxies the old path, and the gateway returns 410 rather than " +
      "redirecting, so a stale client fails loudly instead of silently.";
    expect(leadSentence(text)).toBe(
      "The v2. endpoint is gone and every caller must move to v3 before the " +
        "next release train, which cuts on the first Monday of the month.",
    );
  });
});

describe("rulesFileLabel", () => {
  it("keeps the folder a nested file sits in", () => {
    expect(
      rulesFileLabel("packages/frontend/@n8n/design-system/AGENTS.md"),
    ).toBe("design-system/AGENTS.md");
  });

  it("leaves a root file as it is", () => {
    expect(rulesFileLabel("CLAUDE.md")).toBe("CLAUDE.md");
    expect(rulesFileLabel(".github/copilot-instructions.md")).toBe(
      ".github/copilot-instructions.md",
    );
  });
});

describe("repoLabel", () => {
  it.each([
    ["https://github.com/n8n-io/n8n", "n8n-io/n8n"],
    ["https://github.com/n8n-io/n8n.git", "n8n-io/n8n"],
    ["git@github.com:n8n-io/n8n.git", "n8n-io/n8n"],
    ["https://gitlab.com/group/sub/repo", "sub/repo"],
  ])("names %s as %s", (url, label) => {
    expect(repoLabel(url)).toBe(label);
  });

  it("names nothing it cannot read", () => {
    expect(repoLabel(null)).toBeNull();
    expect(repoLabel(undefined)).toBeNull();
    expect(repoLabel("")).toBeNull();
    expect(repoLabel("https://github.com/")).toBeNull();
  });
});
