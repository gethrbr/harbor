// The owner conflict-resolution card. Props-driven
// tests: the three actions fire the right payload, the verdict drives which action
// is suggested, non-managers get a read-only card, and the basis / impact / owner
// lines render (incl. the null-basis and null-owner fallbacks).
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { RoutedConflict } from "@/lib/api/conflicts";
import type { WorkspaceMember } from "@/lib/types/interfaces";

import { ConflictCard } from "./conflict-card";

const hoursAgo = (n: number): string =>
  new Date(Date.now() - n * 3_600_000).toISOString();

function conflict(overrides: Partial<RoutedConflict> = {}): RoutedConflict {
  return {
    id: "conflict_1",
    detectedAt: hoursAgo(2),
    scopeLevel: "WORKSPACE",
    spaceId: null,
    reportingSessions: null,
    decidedBy: "LADDER_AUTHORITY",
    substantiveVerdict: "CHALLENGER_WINS",
    label: "CONTRADICTS",
    detectorScore: 0.9,
    incumbent: {
      id: "inc_1",
      body: "Refunds are issued to store credit.",
      category: "WORKFLOW",
      ownerId: null,
      source: "MANUAL",
      createdAt: hoursAgo(72),
    },
    challenger: {
      kind: "PROPOSAL",
      recommendationId: "rec_1",
      body: "Refunds go back to the original card.",
      category: "WORKFLOW",
      sourceType: "PR_REVIEW",
      provenance: null,
      createdAt: hoursAgo(2),
    },
    ...overrides,
  };
}

const emptyMaps = {
  personById: new Map<string, WorkspaceMember>(),
  scopeNames: { spaces: new Map<string, string>() },
};

function renderCard(
  props: Partial<React.ComponentProps<typeof ConflictCard>> = {},
) {
  const onResolve = vi.fn();
  // Defaults to a draft that never fails; the merge tests pass their own.
  const onDraftMerge = vi.fn().mockResolvedValue({
    body: "Refunds go back to the original card, or to store credit if it expired.",
    fallback: false,
  });
  render(
    <ConflictCard
      conflict={conflict()}
      personById={emptyMaps.personById}
      scopeNames={emptyMaps.scopeNames}
      resolving={false}
      onResolve={onResolve}
      onDraftMerge={onDraftMerge}
      {...props}
    />,
  );
  return { onResolve, onDraftMerge };
}

describe("ConflictCard", () => {
  it("renders both rules and the ladder basis", () => {
    renderCard();
    expect(
      screen.getByText("Refunds are issued to store credit."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Refunds go back to the original card."),
    ).toBeInTheDocument();
    expect(screen.getByText(/more authority/)).toBeInTheDocument();
  });

  // a change of mind reads as two people's
  // sentences, each with their own words.
  it("names who said each side, with their words", () => {
    renderCard({
      conflict: conflict({
        incumbent: {
          ...conflict().incumbent,
          author: { name: "Dana", email: "dana@acme.dev" },
          statedBy: "we always refund to store credit",
        },
        challenger: {
          ...conflict().challenger,
          author: { name: null, email: "maya.r@acme.dev" },
          statedBy: "from now on refunds go back to the card",
        },
      }),
    });

    expect(
      screen.getByText(/we always refund to store credit/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/from now on refunds go back to the card/),
    ).toBeInTheDocument();
    expect(screen.getByText(/said by Dana/)).toBeInTheDocument();
    expect(screen.getByText(/said by Maya R/)).toBeInTheDocument();
    expect(screen.queryByText(/from a PR review/)).not.toBeInTheDocument();
  });

  it("keeps the PR-review attribution for a side nobody stated in words", () => {
    renderCard({
      conflict: conflict({
        challenger: {
          ...conflict().challenger,
          author: { name: "Maya", email: "maya@acme.dev" },
          statedBy: null,
        },
      }),
    });

    expect(screen.getByText(/from a PR review/)).toBeInTheDocument();
    expect(screen.queryByText(/said by/)).not.toBeInTheDocument();
  });

  it("fires the correct action payload for each of the three keep buttons", () => {
    const { onResolve } = renderCard();
    fireEvent.click(screen.getByRole("button", { name: /Keep B/ }));
    fireEvent.click(screen.getByRole("button", { name: /Keep A/ }));
    fireEvent.click(screen.getByRole("button", { name: /don.t conflict/i }));
    expect(onResolve).toHaveBeenNthCalledWith(1, "KEEP_CHALLENGER");
    expect(onResolve).toHaveBeenNthCalledWith(2, "KEEP_INCUMBENT");
    expect(onResolve).toHaveBeenNthCalledWith(3, "KEEP_BOTH");
  });

  it("suggests Keep B when the challenger wins on merits", () => {
    renderCard();
    expect(screen.getByRole("button", { name: /Keep B/ })).toHaveAttribute(
      "data-suggested",
      "true",
    );
    expect(screen.getByRole("button", { name: /Keep A/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
  });

  it("suggests Keep A when the incumbent wins on merits (still routed)", () => {
    renderCard({
      conflict: conflict({ substantiveVerdict: "INCUMBENT_WINS" }),
    });
    expect(screen.getByRole("button", { name: /Keep A/ })).toHaveAttribute(
      "data-suggested",
      "true",
    );
    expect(screen.getByRole("button", { name: /Keep B/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
  });

  it("suggests neither side when there is no substantive verdict", () => {
    renderCard({ conflict: conflict({ substantiveVerdict: null }) });
    expect(screen.getByRole("button", { name: /Keep B/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
    expect(screen.getByRole("button", { name: /Keep A/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
  });

  it("suggests neither side for an owner-locked (CERTIFIED) rung even when the challenger wins on merits", () => {
    renderCard({
      conflict: conflict({
        decidedBy: "LADDER_CERTIFIED",
        substantiveVerdict: "CHALLENGER_WINS",
      }),
    });
    expect(screen.getByRole("button", { name: /Keep B/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
    expect(screen.getByRole("button", { name: /Keep A/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
  });

  it("shows the neutral protected-rule prose for an owner-locked (CERTIFIED) conflict", () => {
    renderCard({
      conflict: conflict({
        decidedBy: "LADDER_CERTIFIED",
        substantiveVerdict: "CHALLENGER_WINS",
      }),
    });
    expect(
      screen.getByText(
        /the current rule is protected, so this needs your confirmation/,
      ),
    ).toBeInTheDocument();
  });

  it("renders no basis line for a null/owner-lock rung without a verdict", () => {
    renderCard({
      conflict: conflict({ decidedBy: null, substantiveVerdict: null }),
    });
    expect(screen.queryByText(/^Why:/)).not.toBeInTheDocument();
  });

  it("shows the projected impact WITH its denominator", () => {
    renderCard({
      conflict: conflict({ reportingSessions: { served: 7, total: 96 } }),
    });
    expect(
      screen.getByText(/served in 7 of 96 reporting sessions/),
    ).toBeInTheDocument();
  });

  it("says a measured zero out loud instead of omitting it", () => {
    renderCard({
      conflict: conflict({ reportingSessions: { served: 0, total: 96 } }),
    });
    expect(
      screen.getByText(/served in 0 of 96 reporting sessions/),
    ).toBeInTheDocument();
  });

  it("says so when nothing was measured, rather than going quiet", () => {
    renderCard({ conflict: conflict({ reportingSessions: null }) });
    expect(screen.getByText(/usage not measured yet/)).toBeInTheDocument();
    expect(screen.queryByText(/served in/)).not.toBeInTheDocument();
  });

  it("credits the owner by name when resolvable, else falls back to the source", () => {
    const person = {
      user: { id: "usr_dana", name: "Dana", email: "dana@acme.com", role: "" },
    } as unknown as WorkspaceMember;
    renderCard({
      conflict: conflict({
        incumbent: { ...conflict().incumbent, ownerId: "usr_dana" },
      }),
      personById: new Map([["usr_dana", person]]),
    });
    expect(screen.getByText(/added by Dana/)).toBeInTheDocument();
  });

  it("falls back to the source label when the incumbent has no owner", () => {
    renderCard(); // ownerId null, source MANUAL
    expect(screen.getByText(/added manually/)).toBeInTheDocument();
  });

  it("disables the actions while a resolve is in flight", () => {
    renderCard({ resolving: true });
    expect(screen.getByRole("button", { name: /Keep B/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Keep A/ })).toBeDisabled();
  });
});

// A supersession pair. The difference from the proposal card is not
// A capture held beside a SIMILAR live rule. The label behind it was
// right about 4 times in 8 on a prod hand-read, so the card must not lean: no
// suggested side even when the ladder has a verdict, and no ladder "why".
describe("ConflictCard: a held neighbour (DUPLICATE / REFINES)", () => {
  it("names a refinement as a possibility, not a conflict", () => {
    renderCard({ conflict: conflict({ label: "REFINES" }) });
    expect(screen.getByText(/May narrow a live rule/)).toBeInTheDocument();
    expect(screen.queryByText(/Conflicting rules/)).not.toBeInTheDocument();
  });

  it("names a duplicate as a possibility too", () => {
    renderCard({ conflict: conflict({ label: "DUPLICATE" }) });
    expect(screen.getByText(/May repeat a live rule/)).toBeInTheDocument();
  });

  it("suggests neither side even when the ladder has a merits verdict", () => {
    renderCard({
      conflict: conflict({
        label: "REFINES",
        substantiveVerdict: "CHALLENGER_WINS",
      }),
    });
    expect(screen.getByRole("button", { name: /Keep B/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
    expect(screen.getByRole("button", { name: /Keep A/ })).toHaveAttribute(
      "data-suggested",
      "false",
    );
    expect(screen.queryByText(/more authority/)).not.toBeInTheDocument();
  });

  it("offers Keep both, which resolves as KEEP_BOTH", () => {
    const { onResolve } = renderCard({
      conflict: conflict({ label: "DUPLICATE" }),
    });
    expect(
      screen.queryByRole("button", { name: /don.t conflict/i }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep both" }));
    expect(onResolve).toHaveBeenCalledWith("KEEP_BOTH");
  });
});

// cosmetic: B is not waiting at the door, it is being injected right now, and
// "Keep A" ARCHIVES it. A card that reads the same for both shapes would let an
// owner retire a live rule thinking they had dismissed a suggestion.
describe("ConflictCard: a landed (supersession) challenger", () => {
  const landed = () => ({
    conflict: conflict({
      challenger: {
        kind: "LANDED" as const,
        conventionId: "conv_challenger",
        body: "Feature gates here fail OPEN, so a gated rollout is inert.",
        category: "OTHER" as const,
        sourceType: null,
        provenance: null,
        createdAt: hoursAgo(2),
      },
    }),
  });

  it("labels B as already live, not as new", () => {
    renderCard(landed());
    expect(screen.getByText("B · also live")).toBeInTheDocument();
    expect(screen.queryByText("B · new")).not.toBeInTheDocument();
    expect(screen.getByText(/an approved rule, live now/)).toBeInTheDocument();
  });

  it("says out loud that Keep A retires B", () => {
    renderCard(landed());
    expect(
      screen.getByRole("button", { name: /Keep A.*archive B/ }),
    ).toBeInTheDocument();
  });

  it("still fires the same three actions", () => {
    const { onResolve } = renderCard(landed());
    fireEvent.click(screen.getByRole("button", { name: /Keep B/ }));
    fireEvent.click(screen.getByRole("button", { name: /Keep A/ }));
    fireEvent.click(screen.getByRole("button", { name: /don.t conflict/i }));
    expect(onResolve).toHaveBeenNthCalledWith(1, "KEEP_CHALLENGER");
    expect(onResolve).toHaveBeenNthCalledWith(2, "KEEP_INCUMBENT");
    expect(onResolve).toHaveBeenNthCalledWith(3, "KEEP_BOTH");
  });

  it("keeps the proposal card's wording untouched", () => {
    renderCard();
    expect(screen.getByText("B · new")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /archive B/ }),
    ).not.toBeInTheDocument();
  });
});

describe("ConflictCard: merging both rules into one", () => {
  it("opens an editor seeded with the drafted rule", async () => {
    const { onDraftMerge } = renderCard();
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );

    expect(onDraftMerge).toHaveBeenCalledTimes(1);
    const box = await screen.findByRole("textbox", { name: /merged rule/i });
    await waitFor(() =>
      expect(box).toHaveValue(
        "Refunds go back to the original card, or to store credit if it expired.",
      ),
    );
    expect(screen.getByText(/Drafted from both rules/)).toBeInTheDocument();
  });

  it("replaces the action row while the editor is open: one question at a time", async () => {
    renderCard();
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    await screen.findByRole("textbox", { name: /merged rule/i });

    expect(
      screen.queryByRole("button", { name: /Keep B/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /don.t conflict/i }),
    ).not.toBeInTheDocument();
  });

  it("sends what the owner edited, not what the model drafted", async () => {
    const { onResolve } = renderCard();
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    const box = await screen.findByRole("textbox", { name: /merged rule/i });
    await waitFor(() => expect(box).not.toHaveValue(""));

    fireEvent.change(box, { target: { value: "  Refunds go to the card.  " } });
    fireEvent.click(
      screen.getByRole("button", { name: /Replace both with this/ }),
    );
    expect(onResolve).toHaveBeenCalledWith("MERGE", "Refunds go to the card.");
  });

  it("falls back to both rules stitched, and SAYS it is a stitch", async () => {
    renderCard({ onDraftMerge: vi.fn().mockRejectedValue(new Error("502")) });
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );

    const box = await screen.findByRole("textbox", { name: /merged rule/i });
    await waitFor(() =>
      expect(box).toHaveValue(
        "Refunds are issued to store credit.\n\nRefunds go back to the original card.",
      ),
    );
    expect(screen.getByText(/Couldn.t draft one/)).toBeInTheDocument();
    expect(
      screen.queryByText(/Drafted from both rules/),
    ).not.toBeInTheDocument();
  });

  it("honours the server's own fallback flag", async () => {
    renderCard({
      onDraftMerge: vi.fn().mockResolvedValue({
        body: "A stitch from the server",
        fallback: true,
      }),
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    expect(await screen.findByText(/Couldn.t draft one/)).toBeInTheDocument();
  });

  it("cancel restores the action row and resolves nothing", async () => {
    const { onResolve } = renderCard();
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    await screen.findByRole("textbox", { name: /merged rule/i });

    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));
    expect(screen.getByRole("button", { name: /Keep B/ })).toBeInTheDocument();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("drops a draft that lands after Cancel", async () => {
    let land: (value: { body: string; fallback: boolean }) => void = () => {};
    renderCard({
      onDraftMerge: vi.fn(
        () =>
          new Promise<{ body: string; fallback: boolean }>((resolve) => {
            land = resolve;
          }),
      ),
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));

    await act(async () => {
      land({ body: "A late draft.", fallback: false });
    });

    expect(screen.queryByRole("textbox", { name: /merged rule/i })).toBeNull();
    expect(screen.getByRole("button", { name: /Keep B/ })).toBeInTheDocument();
  });

  it("refuses to submit an empty merge", async () => {
    renderCard();
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    const box = await screen.findByRole("textbox", { name: /merged rule/i });
    await waitFor(() => expect(box).not.toHaveValue(""));

    fireEvent.change(box, { target: { value: "   " } });
    expect(
      screen.getByRole("button", { name: /Replace both with this/ }),
    ).toBeDisabled();
  });

  it("refuses to submit a merge over the body ceiling, and says by how much", async () => {
    renderCard();
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    const box = await screen.findByRole("textbox", { name: /merged rule/i });
    await waitFor(() => expect(box).not.toHaveValue(""));

    fireEvent.change(box, { target: { value: "x".repeat(8001) } });
    expect(
      screen.getByRole("button", { name: /Replace both with this/ }),
    ).toBeDisabled();
    expect(screen.getByText(/8,001 \/ 8,000 characters/)).toBeInTheDocument();
  });

  it("tells a landed pair that BOTH live rules are retired", async () => {
    renderCard({
      conflict: conflict({
        challenger: {
          kind: "LANDED",
          conventionId: "conv_challenger",
          body: "Refunds go back to the original card.",
          category: "WORKFLOW",
          sourceType: null,
          provenance: null,
          createdAt: hoursAgo(2),
        },
      }),
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    await screen.findByRole("textbox", { name: /merged rule/i });
    expect(screen.getByText(/Archives both rules/)).toBeInTheDocument();
  });

  it("tells a proposal pair that only the current rule is retired", async () => {
    renderCard();
    fireEvent.click(
      screen.getByRole("button", { name: /Merge into one rule/ }),
    );
    await screen.findByRole("textbox", { name: /merged rule/i });
    expect(screen.getByText(/Archives the current rule/)).toBeInTheDocument();
  });
});
