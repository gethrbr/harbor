import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { SuggestionList } from "@/lib/api/guardrails";

import { DraftingNote } from "./suggested-guardrails";

const hoisted = vi.hoisted(() => ({ canRead: true }));

vi.mock("@/lib/api/guardrails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/guardrails")>()),
  useGuardrailDraftsAvailable: () => hoisted.canRead,
}));

const failed = {
  data: { suggestions: [], undrafted: 1 } as unknown as SuggestionList,
  reading: false,
  failed: true,
};

describe("the note when rules could not be read for commands", () => {
  // proof, 2026-12-07: a home with no model key said only "tried again on
  // your next visit", which never explained why.
  // annoyed-user, 12-07: "needs an OpenAI key" read as a must-pay. It says
  // the key is optional, what it adds, and how to add one.
  it("says the key is optional, what it adds, and how to add one", () => {
    hoisted.canRead = false;
    render(<DraftingNote feed={failed} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Optional: with your own OpenAI key, Harbor also reads your rules and suggests commands to block. Everything else here works without one. To add a key, run harbor local keys.",
    );
  });

  it("says it will try again when a key is there and the read failed", () => {
    hoisted.canRead = true;
    render(<DraftingNote feed={failed} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "tried again on your next visit",
    );
  });
});
