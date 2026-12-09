import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UnansweredQuestions } from "@/lib/api/unanswered-questions";

const useUnansweredQuestions = vi.fn();
const dismissMutate = vi.fn();
vi.mock("@/lib/api/unanswered-questions", () => ({
  useUnansweredQuestions: () => useUnansweredQuestions(),
  useDismissUnansweredQuestion: () => ({ mutate: dismissMutate }),
}));

// The component has to load AFTER the mock is registered, and a static import
// down here is an `import/order` error. Same idiom as `stale-queues.test.tsx`.
const { SuggestedRules } = await import("./suggested-rules");

const group = (over: Partial<UnansweredQuestions["groups"][number]> = {}) => ({
  key: "deploy rollback staging",
  terms: ["staging", "rollback", "deploy"],
  asks: 9,
  sessions: 4,
  lastAskedAt: "2026-09-19T10:00:00Z",
  ...over,
});

const payload = (
  over: Partial<UnansweredQuestions> = {},
): UnansweredQuestions => ({
  groups: [
    group(),
    group({
      key: "retry github webhook",
      terms: ["github", "webhook", "retry"],
      asks: 5,
      sessions: 3,
    }),
  ],
  emptyRecalls: 41,
  truncated: false,
  windowDays: 30,
  floors: { asks: 3, sessions: 2, terms: 3 },
  groupsFound: 2,
  ...over,
});

const renderControl = ({ canDismiss = true } = {}) =>
  render(
    <MemoryRouter>
      <SuggestedRules canDismiss={canDismiss} />
    </MemoryRouter>,
  );

/** The rows live in a popover, so nothing is in the DOM until it is opened. */
const openPanel = () => {
  fireEvent.click(screen.getByRole("button", { name: /suggested rule/ }));
};

beforeEach(() => {
  useUnansweredQuestions.mockReset();
  dismissMutate.mockReset();
});

describe("the control in the toolbar", () => {
  it("counts the gaps without opening anything", () => {
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl();

    expect(
      screen.getByRole("button", { name: /2 suggested rules/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("staging rollback deploy"),
    ).not.toBeInTheDocument();
  });

  it("counts one gap in the singular", () => {
    useUnansweredQuestions.mockReturnValue({
      data: payload({ groups: [group()], groupsFound: 1 }),
    });
    renderControl();

    expect(
      screen.getByRole("button", { name: /1 suggested rule$/ }),
    ).toBeInTheDocument();
  });
});

describe("what the panel says", () => {
  it("shows each group's words, asks and sessions", () => {
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl();
    openPanel();

    expect(screen.getByText("staging rollback deploy")).toBeInTheDocument();
    expect(screen.getByText("9 asks · 4 sessions")).toBeInTheDocument();
    expect(screen.getByText("github webhook retry")).toBeInTheDocument();
    expect(screen.getByText("5 asks · 3 sessions")).toBeInTheDocument();
  });

  it("renders the words in the order they were asked, never re-sorted", () => {
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl();
    openPanel();

    expect(screen.getByText("staging rollback deploy")).toBeInTheDocument();
    expect(
      screen.queryByText("deploy rollback staging"),
    ).not.toBeInTheDocument();
  });

  it("names all three floors, the denominator and the window", () => {
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl();
    openPanel();

    const sentence = screen.getByText(/Your agents searched for these/);
    expect(sentence).toHaveTextContent("3 or more words");
    expect(sentence).toHaveTextContent("3 or more times");
    expect(sentence).toHaveTextContent("2 or more sessions");
    expect(sentence).toHaveTextContent("41 empty searches");
    expect(sentence).toHaveTextContent("last 30 days");
  });

  it("shows a long search in full, wrapped, never cut to one line", () => {
    const long = [
      "api",
      "error",
      "computer",
      "sleep",
      "mid",
      "response",
      "retry",
      "stream",
      "reconnect",
      "citationpromptshown",
    ];
    useUnansweredQuestions.mockReturnValue({
      data: payload({
        groups: [group({ key: long.join(" "), terms: long })],
        groupsFound: 1,
      }),
    });
    renderControl();
    openPanel();

    const cell = screen.getByText(long.join(" "));
    expect(cell.className).not.toContain("truncate");
    expect(cell.className).toContain("break-words");
  });
});

describe("the control's own colour", () => {
  it("paints the words and the glyph, rather than inheriting the grey", () => {
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl();

    const trigger = screen.getByRole("button", { name: /suggested rules/ });
    expect(trigger.className).toContain("text-secondary-foreground");
    expect(trigger.className).not.toContain("text-text-secondary");
    expect(trigger.querySelector("svg")?.getAttribute("class")).not.toContain(
      "text-text-",
    );
  });
});

describe("Write", () => {
  it("carries the question into the existing create deep link", () => {
    useUnansweredQuestions.mockReturnValue({
      data: payload({ groups: [group()], groupsFound: 1 }),
    });
    renderControl();
    openPanel();

    const href = screen
      .getByRole("link", { name: "Write" })
      .getAttribute("href")!;
    const url = new URL(href, "https://example.invalid");
    expect(url.pathname).toBe("/library");
    const params = url.searchParams;
    expect(params.get("new")).toBe("rule");
    expect(params.get("asked")).toBe("staging rollback deploy");
  });

  it("never sends the words under a name that means the rule body", () => {
    useUnansweredQuestions.mockReturnValue({
      data: payload({ groups: [group()], groupsFound: 1 }),
    });
    renderControl();
    openPanel();

    const href = screen
      .getByRole("link", { name: "Write" })
      .getAttribute("href")!;
    expect(href).not.toContain("terms=");
    expect(href).not.toContain("body=");
  });
});

describe("the silences", () => {
  it("closes the panel on the way to the drawer", () => {
    useUnansweredQuestions.mockReturnValue({
      data: payload({ groups: [group()], groupsFound: 1 }),
    });
    renderControl();
    openPanel();
    expect(screen.getByText("staging rollback deploy")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Write" }));

    expect(
      screen.queryByText("staging rollback deploy"),
    ).not.toBeInTheDocument();
  });

  it("renders NOTHING when no group cleared the floors", () => {
    useUnansweredQuestions.mockReturnValue({
      data: payload({ groups: [], groupsFound: 0 }),
    });
    const { container } = renderControl();

    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing while the query is still loading", () => {
    useUnansweredQuestions.mockReturnValue({ data: undefined });
    const { container } = renderControl();

    expect(container).toBeEmptyDOMElement();
  });
});

describe("a payload that is not what the type claims", () => {
  it("renders nothing instead of throwing when groups is missing", () => {
    useUnansweredQuestions.mockReturnValue({ data: { emptyRecalls: 9 } });
    const { container } = renderControl();

    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing instead of throwing when groups is not an array", () => {
    useUnansweredQuestions.mockReturnValue({
      data: { groups: "not an array", emptyRecalls: 9 },
    });
    const { container } = renderControl();

    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing instead of throwing when the payload is a list", () => {
    // One mock for every url, returning a recommendations payload.
    useUnansweredQuestions.mockReturnValue({
      data: [{ id: "rec_1", body: "not an unanswered payload" }],
    });
    const { container } = renderControl();

    expect(container).toBeEmptyDOMElement();
  });
});

describe("more gaps than the panel lists at once", () => {
  const manyOf = (held: number) =>
    payload({
      groups: Array.from({ length: held }, (_, i) => ({
        key: `term${i} missing answer`,
        terms: [`term${i}`, "missing", "answer"],
        asks: held - i,
        sessions: 2,
        lastAskedAt: "2026-09-19T10:00:00Z",
      })),
      groupsFound: held,
    });

  it("lists six and says so, rather than implying that is all of them", () => {
    useUnansweredQuestions.mockReturnValue({ data: manyOf(9) });
    renderControl();
    openPanel();

    expect(screen.getAllByRole("link", { name: "Write" })).toHaveLength(6);
    expect(screen.getByText("Showing 6 of 9.")).toBeInTheDocument();
  });

  it("says nothing about a cut when every gap is on screen", () => {
    useUnansweredQuestions.mockReturnValue({ data: manyOf(4) });
    renderControl();
    openPanel();

    expect(screen.getAllByRole("link", { name: "Write" })).toHaveLength(4);
    expect(screen.queryByText(/Showing \d+ of/)).not.toBeInTheDocument();
  });
});

describe("Dismiss", () => {
  it("dismisses that row's group, not another", () => {
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl();
    openPanel();

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss github webhook retry" }),
    );

    expect(dismissMutate).toHaveBeenCalledTimes(1);
    expect(dismissMutate.mock.calls[0][0].key).toBe("retry github webhook");
  });

  it("is not where focus lands when the panel opens", () => {
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl();
    openPanel();

    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("is not drawn for someone the route would refuse", () => {
    // The route holds `knowledge.curate` at the workspace. A button that can
    // only answer 403 is not offered.
    useUnansweredQuestions.mockReturnValue({ data: payload() });
    renderControl({ canDismiss: false });
    openPanel();

    expect(screen.getAllByRole("link", { name: "Write" })).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: /^Dismiss/ }),
    ).not.toBeInTheDocument();
  });
});
