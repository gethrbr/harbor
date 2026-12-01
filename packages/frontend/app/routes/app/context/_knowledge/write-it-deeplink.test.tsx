import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/unanswered-questions", () => ({
  useDismissUnansweredQuestion: () => ({ mutate: vi.fn() }),
  useUnansweredQuestions: () => ({
    data: {
      groups: [
        {
          key: "deploy rollback staging",
          terms: ["staging", "rollback", "deploy"],
          asks: 9,
          sessions: 4,
          lastAskedAt: "2026-09-19T10:00:00Z",
        },
      ],
      emptyRecalls: 41,
      truncated: false,
      windowDays: 30,
      floors: { asks: 3, sessions: 2, terms: 3 },
      groupsFound: 1,
    },
  }),
}));

vi.mock("@/lib/api/context-overview", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAtomUsage: () => ({ data: undefined, isLoading: false }),
  useReviewCatches: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("@/lib/api/space-reach", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSpaceReach: () => ({ data: undefined, isLoading: false }),
}));

const { SuggestedRules } = await import("./suggested-rules");
const { parseNewKind } = await import("./knowledge-filters");
const { RuleDetailDrawer } = await import("../_kb/rule-detail-drawer");

describe("the href the section emits", () => {
  it("parses back into the kind and the words the consumer reads", () => {
    render(
      <MemoryRouter>
        <SuggestedRules canDismiss={false} />
      </MemoryRouter>,
    );
    // The rows live in a popover; nothing is in the DOM until it is opened.
    fireEvent.click(screen.getByRole("button", { name: /suggested rule/ }));

    const href = screen
      .getByRole("link", { name: "Write" })
      .getAttribute("href")!;
    const params = new URL(href, "https://example.invalid").searchParams;

    // The two reads `use-knowledge-list.ts` actually performs.
    expect(parseNewKind(params.get("new"))).toBe("rule");
    expect(params.get("asked")).toBe("staging rollback deploy");
  });

  it("names the param for the question, not for the rule", () => {
    render(
      <MemoryRouter>
        <SuggestedRules canDismiss={false} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /suggested rule/ }));
    const href = screen
      .getByRole("link", { name: "Write" })
      .getAttribute("href")!;
    expect(href).not.toContain("terms=");
  });
});

describe("the drawer honours what arrives", () => {
  const renderDrawer = (askedAbout?: string) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <RuleDetailDrawer
            open
            onOpenChange={() => {}}
            convention={null}
            {...(askedAbout ? { askedAbout } : {})}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

  it("shows the question above the field", () => {
    renderDrawer("staging rollback deploy");
    expect(screen.getByText(/Your agents searched for/)).toBeInTheDocument();
    expect(screen.getByText("staging rollback deploy")).toBeInTheDocument();
  });

  it("leaves the body EMPTY, the search is not a draft of the rule", () => {
    renderDrawer("staging rollback deploy");
    const textarea = document.querySelector("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe("");
  });

  it("hides the generic starters, the question is the prompt", () => {
    renderDrawer("staging rollback deploy");
    expect(
      screen.queryByText(/Not sure what a rule looks like/),
    ).not.toBeInTheDocument();
  });

  it("still offers them on a create that carried no question", () => {
    // The control arm: this is the case the starters were built for, and
    // gating them on the new prop must not switch them off everywhere.
    renderDrawer();
    expect(
      screen.getByText(/Not sure what a rule looks like/),
    ).toBeInTheDocument();
  });

  it("still opens empty, and silent, when no question was carried", () => {
    renderDrawer();
    const textarea = document.querySelector("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe("");
    expect(
      screen.queryByText(/Your agents searched for/),
    ).not.toBeInTheDocument();
  });
});
