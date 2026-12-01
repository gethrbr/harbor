import { describe, expect, it } from "vitest";

import { namesACommand } from "./guardrails";

describe("namesACommand", () => {
  it.each([
    "Never run `prisma migrate reset` against harbor_dev; it wipes the seed data.",
    "Never `git stash` in the shared worktree.",
    "Install with `npm ci --ignore-scripts`, never a bare `npm ci`.",
    "Never `journey-deploy prod` from a laptop.",
    "Never `docker compose down -v` on the dev stack.",
  ])("offers it on %s", (body) => {
    expect(namesACommand(body)).toBe(true);
  });

  it.each([
    // No backticks at all, the common case.
    "Toasts are for confirmations only. Anything a user must act on lives inline.",
    "Retries use exponential backoff with full jitter.",
    // One word in backticks is an identifier, not a command.
    "Never use the `any` type; use `unknown` and narrow it.",
    "Wrap every `localStorage` read and write in try/catch.",
    // An HTTP route, not a shell command.
    "The fires route `POST /v1/workspaces/:id/context/guardrails/fires` takes runner auth only.",
    // A command with no backticks is not offered.
    "We never use yarn in this repo.",
  ])("does not offer it on %s", (body) => {
    expect(namesACommand(body)).toBe(false);
  });
});
