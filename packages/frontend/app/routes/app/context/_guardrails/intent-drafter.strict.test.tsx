import { StrictMode } from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { GuardrailMatcher } from "@/lib/api/guardrails";

import { IntentBar, useIntentDrafter } from "./intent-drafter";

/** The page's two places: the bar, and the pane it opens beside the list. */
function BarWithPane({
  describe,
}: {
  describe: (matcher: GuardrailMatcher) => string;
}): React.ReactElement {
  const drafter = useIntentDrafter(describe);
  return (
    <>
      <IntentBar drafter={drafter} />
      {drafter.pane}
    </>
  );
}

const post = vi.fn();

vi.mock("@/lib/api/axios", () => ({
  default: { post: (...args: unknown[]) => post(...args) },
}));

vi.mock("@/stores/workspaces", () => ({
  useWorkspaceStore: (select: (s: unknown) => unknown) =>
    select({ activeWorkspace: { id: "ws_1" } }),
}));

describe("IntentBar under StrictMode", () => {
  it("shows the drafted rules once the server answers", async () => {
    post.mockResolvedValue({
      data: {
        success: true,
        data: {
          outcome: "rules",
          rules: [
            {
              kind: "command",
              matcher: { program: "aws", argv: ["iam", "create-user"] },
              title: "Agents must never change AWS IAM.",
              reason: "Catches creating a user.",
              wouldStop: [],
            },
          ],
          wouldPass: [],
          leftToTheRule: null,
          questions: [],
          ruleText: "Agents must never change AWS IAM.",
        },
      },
    });

    render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <BarWithPane
            describe={(matcher) =>
              "program" in matcher
                ? [matcher.program, ...(matcher.argv ?? [])].join(" ")
                : "other"
            }
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Never change AWS IAM" }),
    );

    expect(await screen.findByText("aws iam create-user")).toBeInTheDocument();
    expect(screen.queryByText(/Drafting rules/)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });
});
