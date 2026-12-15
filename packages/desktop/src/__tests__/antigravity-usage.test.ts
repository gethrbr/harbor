import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { antigravityLimitsOf, AntigravityUsage } from "../antigravity-usage.js";

import type { ListRunner } from "../agent-catalog.js";

/** `agy usage --json` as agy 1.5.31 printed it, with the text table left out. */
const usage = (
  gemini: { weekly: number; fiveHour: number },
  other = { weekly: 1, fiveHour: 1 },
): string =>
  JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        description:
          "Within each group, models share a weekly limit and a 5-hour limit.",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: gemini.weekly,
                reset_time: "2026-12-22T13:56:03Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: gemini.fiveHour,
                reset_time: "2026-12-15T18:56:03Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: other.weekly,
              },
              { id: "3p-5h", window: "5h", remaining_fraction: other.fiveHour },
            ],
          },
        ],
      },
    },
  });

describe("antigravityLimitsOf", () => {
  it("reads the used group as a 5-hour and a weekly row, untouched groups left out", () => {
    expect(
      antigravityLimitsOf(
        usage({ weekly: 0.9882839918136597, fiveHour: 0.9731359481811523 }),
      ),
    ).toEqual([
      {
        label: "5-hour limit",
        usedPercent: 3,
        windowMinutes: 300,
        resetsAt: "2026-12-15T18:56:03.000Z",
      },
      {
        label: "Weekly limit",
        usedPercent: 1,
        windowMinutes: 10080,
        resetsAt: "2026-12-22T13:56:03.000Z",
      },
    ]);
  });

  it("names each group when more than one was used", () => {
    const limits = antigravityLimitsOf(
      usage({ weekly: 0.5, fiveHour: 0.2 }, { weekly: 0.9, fiveHour: 1 }),
    );
    expect(limits?.map((limit) => [limit.label, limit.usedPercent])).toEqual([
      ["5-hour limit, Gemini models", 80],
      ["Weekly limit, Gemini models", 50],
      ["5-hour limit, Claude and GPT models", 0],
      ["Weekly limit, Claude and GPT models", 10],
    ]);
  });

  it("shows the first group at 0% when nothing was used yet", () => {
    const limits = antigravityLimitsOf(
      usage({ weekly: 1, fiveHour: 1 }).replace(
        /"reset_time":"[^"]+"/g,
        '"x":0',
      ),
    );
    expect(limits).toEqual([
      {
        label: "5-hour limit",
        usedPercent: 0,
        windowMinutes: 300,
        resetsAt: null,
      },
      {
        label: "Weekly limit",
        usedPercent: 0,
        windowMinutes: 10080,
        resetsAt: null,
      },
    ]);
  });

  it("is null for output that is not the usage answer", () => {
    expect(
      antigravityLimitsOf("Gemini Models\tWeekly Limit Remaining\t99%"),
    ).toBeNull();
    expect(
      antigravityLimitsOf(
        JSON.stringify({ status: "ERROR", error: "not signed in" }),
      ),
    ).toBeNull();
  });
});

describe("AntigravityUsage", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "antigravity-usage-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "agy"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "agy"), 0o755);
    env = { PATH: bin, HOME: root };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("asks `agy usage --json` in the home folder, at most once a minute", async () => {
    const asked: string[][] = [];
    let now = 1_000_000;
    const run: ListRunner = (_file, args, options) => {
      asked.push([...args, options.cwd]);
      return Promise.resolve(usage({ weekly: 0.6, fiveHour: 0.9 }));
    };
    const reader = new AntigravityUsage({
      env,
      cwd: root,
      run,
      now: () => now,
      platform: "darwin",
    });
    const first = await reader.read();
    expect(first).toMatchObject({
      vendor: "antigravity",
      billing: "subscription",
      at: new Date(1_000_000).toISOString(),
    });
    expect(first?.limits.map((limit) => limit.usedPercent)).toEqual([10, 40]);
    now += 30_000;
    await reader.read();
    expect(asked).toEqual([["usage", "--json", root]]);
    now += 31_000;
    await reader.read();
    expect(asked).toHaveLength(2);
  });

  it("is null without agy, and asks again after a failed answer", async () => {
    expect(
      await new AntigravityUsage({
        env: { PATH: join(root, "none") },
        cwd: root,
        run: () => Promise.resolve(usage({ weekly: 1, fiveHour: 1 })),
      }).read(),
    ).toBeNull();
    let calls = 0;
    const reader = new AntigravityUsage({
      env,
      cwd: root,
      platform: "darwin",
      run: () =>
        Promise.resolve(
          ++calls === 1 ? null : usage({ weekly: 0.5, fiveHour: 0.5 }),
        ),
    });
    expect(await reader.read()).toBeNull();
    expect((await reader.read())?.limits).toHaveLength(2);
    expect(calls).toBe(2);
  });
});
