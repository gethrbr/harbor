import type { ReactElement } from "react";

import { render as renderBare, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ARCHIVED_BY_PERSON } from "@/lib/edition-copy";

import { RetirementNote } from "./retirement-note";
import type { AtomRetirement } from "../../../../lib/api/retirements";

/** The note can link to another row, so it renders inside a router. */
const render = (ui: ReactElement) =>
  renderBare(<MemoryRouter>{ui}</MemoryRouter>);

const EVIDENCE =
  "`packages/backend/src/services/doc.service.ts` was deleted from the repository, and this rule names `services/doc.service.ts`.";

function receipt(over: Partial<AtomRetirement> = {}): AtomRetirement {
  return {
    atomId: "ka_conv_c1",
    conventionId: "c1",
    factId: null,
    outcome: "retired",
    cause: "subject-death",
    undecidableReason: null,
    evidence: EVIDENCE,
    signalKind: "repo_push",
    signalRef: "403dce0f1234567",
    reposInScope: 1,
    citationCount: null,
    decidedAt: "2026-08-13T12:00:00.000Z",
    ...over,
  };
}

describe("RetirementNote", () => {
  it("renders nothing when the row has no receipt", () => {
    const { container } = render(<RetirementNote receipt={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("quotes the evidence sentence VERBATIM", () => {
    // It was copied at decision time precisely so a later push could not
    // rewrite it; paraphrasing here would throw that away.
    render(<RetirementNote receipt={receipt()} />);
    expect(screen.getByText(new RegExp("doc\\.service\\.ts"))).toBeTruthy();
  });

  it("says a machine did it, so it is distinguishable from an archive by hand", () => {
    render(<RetirementNote receipt={receipt()} />);
    expect(screen.getByText("Archived automatically")).toBeTruthy();
  });

  it("names the commit, short, so a reader can walk back to the push", () => {
    render(<RetirementNote receipt={receipt()} />);
    expect(screen.getByText("403dce0")).toBeTruthy();
  });

  describe("a superseded rule leads to the one that replaced it", () => {
    const superseded = receipt({
      cause: "supersession",
      evidence:
        'Superseded by a newer approved rule a reviewer chose over it: "Use Vitest for unit tests."',
      signalKind: "supersession",
      signalRef: "cmwinner0rule1",
    });

    it("links to the winning rule on the knowledge page", () => {
      render(<RetirementNote receipt={superseded} />);
      const link = screen.getByRole("link", {
        name: "Open the rule that replaced it",
      });
      expect(link.getAttribute("href")).toBe("/knowledge?edit=cmwinner0rule1");
      // A row id is not a commit: no sha chip made from it.
      expect(screen.queryByText("cmwinne")).toBeNull();
    });

    it("CONTROL: any other cause keeps its commit chip and gets no link", () => {
      render(<RetirementNote receipt={receipt()} />);
      expect(screen.getByText("403dce0")).toBeTruthy();
      expect(screen.queryByRole("link")).toBeNull();
    });
  });

  describe("a rule a person's own correction replaced", () => {
    const corrected = receipt({
      cause: "supersession",
      evidence:
        'Dana Cohen corrected it, and the rule now served is: "Deploys go through `ship prod`."',
      signalKind: "person_correction",
      signalRef: "cmwinner0rule1",
    });

    it("says a correction replaced it, names the person, and keeps Restore", () => {
      render(<RetirementNote receipt={corrected} onRestore={() => {}} />);
      expect(screen.getByText("Replaced by a correction")).toBeTruthy();
      expect(screen.getByText(/Dana Cohen corrected it/)).toBeTruthy();
      expect(screen.queryByText("Archived automatically")).toBeNull();
      expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
      expect(
        screen.getByRole("link", { name: "Open the rule that replaced it" }),
      ).toBeTruthy();
    });

    it("CONTROL: a reviewer's supersession still reads 'Archived automatically'", () => {
      render(
        <RetirementNote
          receipt={receipt({
            cause: "supersession",
            signalKind: "approved_fact",
          })}
        />,
      );
      expect(screen.getByText("Archived automatically")).toBeTruthy();
    });
  });

  describe("the citation count", () => {
    it("says NOT MEASURED, never 'never cited', when the count is null", () => {
      render(<RetirementNote receipt={receipt({ citationCount: null })} />);
      expect(screen.getByText(/citations not measured/)).toBeTruthy();
      expect(screen.queryByText(/never cited/)).toBeNull();
    });

    it("says 'never cited' only when 0 was actually measured", () => {
      render(<RetirementNote receipt={receipt({ citationCount: 0 })} />);
      expect(screen.getByText(/never cited/)).toBeTruthy();
    });

    it("counts sessions, and gets the singular right", () => {
      render(<RetirementNote receipt={receipt({ citationCount: 1 })} />);
      expect(screen.getByText(/cited in 1 session\b/)).toBeTruthy();
    });

    it("pluralises above one", () => {
      render(<RetirementNote receipt={receipt({ citationCount: 4 })} />);
      expect(screen.getByText(/cited in 4 sessions/)).toBeTruthy();
    });
  });

  describe("the PROPOSED outcome: where 10 of 10 real findings land", () => {
    const proposed = receipt({
      outcome: "proposed",
      undecidableReason: "multi-repo-scope",
      reposInScope: 3,
      evidence: `${EVIDENCE} This rule is served to 3 repositories, so one repository's deletion cannot prove its subject is gone. It may still exist in a sibling repository.`,
    });

    it("does not claim the rule was retired", () => {
      render(<RetirementNote receipt={proposed} />);
      expect(screen.getByText("May be out of date")).toBeTruthy();
      expect(screen.queryByText("Archived automatically")).toBeNull();
    });

    it("carries the reason it declined, so the row is not a bare accusation", () => {
      render(<RetirementNote receipt={proposed} />);
      expect(screen.getByText(/3 repositories/)).toBeTruthy();
    });

    it("offers NO Restore: nothing was taken away to put back", () => {
      const onRestore = vi.fn();
      render(<RetirementNote receipt={proposed} onRestore={onRestore} />);
      expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
    });
  });

  describe("the way back", () => {
    it("offers Restore on a retired row the reader can manage", () => {
      const onRestore = vi.fn();
      render(<RetirementNote receipt={receipt()} onRestore={onRestore} />);
      screen.getByRole("button", { name: "Restore" }).click();
      expect(onRestore).toHaveBeenCalledTimes(1);
    });

    it("still explains itself to a reader who cannot manage the row", () => {
      // The receipt rule asks for reversibility, not for silence when a person lacks the
      // permission: knowing WHY a rule vanished is not a privileged act.
      render(<RetirementNote receipt={receipt()} />);
      expect(screen.getByText("Archived automatically")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
    });
  });

  describe("the headline follows the CAUSE", () => {
    it("never calls a person's archive automatic", () => {
      render(
        <RetirementNote
          receipt={receipt({
            cause: "human",
            evidence: "A person archived or revoked this rule from a surface.",
          })}
        />,
      );
      expect(screen.queryByText("Archived automatically")).toBeNull();
      expect(screen.getByText(ARCHIVED_BY_PERSON)).toBeTruthy();
    });

    it.each([
      ["expiry", "Expired"],
      ["cap", "Evicted by the rule limit"],
      ["retention", "Aged out of the retention window"],
      ["decay", "Faded from lookups"],
      ["unused", "Archived for no use"],
    ])("names the machine cause: %s", (cause, headline) => {
      render(<RetirementNote receipt={receipt({ cause })} />);
      expect(screen.getByText(headline)).toBeTruthy();
    });

    it.each([
      "subject-death",
      "supersession",
      "revert",
      "mirror-heal",
      "reconcile",
    ])(
      "keeps 'Archived automatically' for %s: the earlier machine-only behaviour is unchanged",
      (cause) => {
        render(<RetirementNote receipt={receipt({ cause })} />);
        expect(screen.getByText("Archived automatically")).toBeTruthy();
      },
    );

    it("an UNKNOWN cause claims no agency at all", () => {
      render(
        <RetirementNote receipt={receipt({ cause: "some-future-cause" })} />,
      );
      expect(screen.getByText("No longer reaches agents")).toBeTruthy();
      expect(screen.queryByText("Archived automatically")).toBeNull();
    });

    it("says 'unspecified' no longer reaches agents rather than inventing a reason", () => {
      render(<RetirementNote receipt={receipt({ cause: "unspecified" })} />);
      expect(screen.getByText("No longer reaches agents")).toBeTruthy();
    });

    it("CONTROL: a proposed row still reads as a warning whatever the cause", () => {
      render(
        <RetirementNote
          receipt={receipt({ cause: "human", outcome: "proposed" })}
        />,
      );
      expect(screen.getByText("May be out of date")).toBeTruthy();
      expect(screen.queryByText(ARCHIVED_BY_PERSON)).toBeNull();
    });
  });

  describe("a rule a newer rule replaced under Harbor's own policy", () => {
    const replaced = receipt({
      cause: "supersession",
      evidence:
        'A newer rule from Dana Cohen\'s agent replaced it, and the rule now served is: "Deploys go through `ship prod`."',
      signalKind: "newest_rule",
      signalRef: "cmwinner0rule1",
    });

    it("says a newer rule replaced it, names whose agent, and keeps Restore", () => {
      render(<RetirementNote receipt={replaced} onRestore={() => {}} />);
      expect(screen.getByText("Replaced by a newer rule")).toBeTruthy();
      expect(screen.getByText(/Dana Cohen's agent replaced it/)).toBeTruthy();
      expect(screen.queryByText("Archived automatically")).toBeNull();
      expect(screen.queryByText("Replaced by a correction")).toBeNull();
      expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
      expect(
        screen.getByRole("link", { name: "Open the rule that replaced it" }),
      ).toBeTruthy();
    });
  });
});
