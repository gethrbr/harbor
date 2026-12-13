import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderAt } from "@/components/km/test-kit";

import { OUTBOUND_CALLS, WhatHarborSends } from "./what-harbor-sends";

const README = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "README.md",
);

function open(): HTMLElement {
  renderAt("/settings/agents", [
    { path: "/settings/agents", element: <WhatHarborSends /> },
  ]);
  return screen
    .getByRole("heading", { name: "What Harbor sends" })
    .closest("section") as HTMLElement;
}

describe("What Harbor sends", () => {
  it("lists every call off the computer with a way to turn it off", () => {
    const section = open();
    for (const call of OUTBOUND_CALLS) {
      expect(within(section).getByText(call.label)).toBeTruthy();
      expect(within(section).getByText(call.what)).toBeTruthy();
    }
    expect(within(section).getAllByText("Turn off:")).toHaveLength(
      OUTBOUND_CALLS.length,
    );
    expect(within(section).getByText("harbor telemetry off")).toBeTruthy();
    expect(within(section).getByText("HARBOR_UPDATE_CHECK=off")).toBeTruthy();
    expect(within(section).getByText("DO_NOT_TRACK=1")).toBeTruthy();
    expect(
      within(section).getByText("HARBOR_BACKGROUND_JOBS=off"),
    ).toBeTruthy();
  });

  it("says the usage count is off unless turned on", () => {
    open();
    expect(screen.getByText(/^Off unless you turn it on\./)).toBeTruthy();
  });

  it("matches the README's section: the same hosts and the same switches", () => {
    const readme = readFileSync(README, "utf8");
    const start = readme.indexOf("### What Harbor sends");
    expect(start).toBeGreaterThan(-1);
    const network = readme.slice(readme.indexOf("### Network calls"));
    for (const word of [
      "us.i.posthog.com",
      "registry.npmjs.org",
      "cdn.sheetjs.com",
      "HARBOR_UPDATE_CHECK=off",
      "DO_NOT_TRACK=1",
      "HARBOR_BACKGROUND_JOBS=off",
      "harbor local stop",
      "harbor telemetry off",
    ]) {
      expect(network, word).toContain(word);
    }
  });

  it("names no download at run time for reading images: the text data is installed with the app", () => {
    const section = open();
    const readme = readFileSync(README, "utf8");
    const network = readme.slice(readme.indexOf("### Network calls"));
    expect(network).not.toContain("cdn.jsdelivr.net");
    expect(section.textContent).not.toContain("cdn.jsdelivr.net");
    expect(within(section).getByText(/installed with the app\.$/)).toBeTruthy();
  });

  it("says a harbor.env edit takes effect after a stop and a start", () => {
    const readme = readFileSync(README, "utf8");
    const config = readme.slice(readme.indexOf("## Configuration"));
    expect(config).toContain("`harbor local stop`, then `harbor local`");
    expect(readme).not.toContain("After an edit, run `harbor local` again");
  });

  it("uses no em dash", () => {
    for (const call of OUTBOUND_CALLS) {
      expect(call.what).not.toContain(String.fromCharCode(0x2014));
    }
  });
});
