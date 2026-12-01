import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { UNNAMED_PERSON } from "@/lib/edition-copy";

import { CaptureEvidence } from "./capture-evidence";

describe("CaptureEvidence", () => {
  it("renders the quote the agent said the rule rests on", () => {
    render(
      <CaptureEvidence evidence={{ snippets: ["const RETRY_LIMIT = 3;"] }} />,
    );

    expect(screen.getByText(/const RETRY_LIMIT = 3;/)).toBeInTheDocument();
  });

  it("renders every quote, not just the first", () => {
    render(
      <CaptureEvidence
        evidence={{ snippets: ["first quote", "second quote"] }}
      />,
    );

    expect(screen.getByText(/first quote/)).toBeInTheDocument();
    expect(screen.getByText(/second quote/)).toBeInTheDocument();
  });

  it("names each cited file", () => {
    // Asserted on the rendered TEXT rather than one element, because a path is
    // split across two spans so its filename can survive truncation.
    const { container } = render(
      <CaptureEvidence
        evidence={{ files: ["src/payments.ts", "src/retry.ts"] }}
      />,
    );

    const text = container.textContent ?? "";
    expect(text).toContain("src/payments.ts");
    expect(text).toContain("src/retry.ts");
  });

  it("keeps the filename whole when the directory has to be cut", () => {
    // Plain `truncate` clips the tail, which on a repo path is the only part
    // that identifies the file. The directory is the half that may be lost.
    const { container } = render(
      <CaptureEvidence
        evidence={{
          files: ["packages/backend/src/services/payments.service.ts"],
        }}
      />,
    );

    const truncated = container.querySelector(".truncate");
    expect(truncated?.textContent).toBe("packages/backend/src/services/");
    expect(truncated?.nextElementSibling?.textContent).toBe(
      "payments.service.ts",
    );
    expect(truncated?.nextElementSibling?.className).toContain("shrink-0");
  });

  it("handles a bare filename with no directory at all", () => {
    const { container } = render(
      <CaptureEvidence evidence={{ files: ["README.md"] }} />,
    );

    expect(screen.getByText("README.md")).toBeInTheDocument();
    expect(container.querySelector(".truncate")?.textContent).toBe("");
  });

  it("says so when the agent cited files but quoted nothing", () => {
    render(<CaptureEvidence evidence={{ files: ["src/payments.ts"] }} />);

    expect(screen.getByText(/cited no quote/i)).toBeInTheDocument();
  });

  it("says nothing about quotes when it has one", () => {
    render(<CaptureEvidence evidence={{ snippets: ["a quote"] }} />);

    expect(screen.queryByText(/cited no quote/i)).not.toBeInTheDocument();
  });

  it("counts the rules it rested on, in words, and does not link them", () => {
    const { container } = render(
      <CaptureEvidence
        evidence={{ atomIds: ["atom_1", "atom_2", "atom_3"] }}
      />,
    );

    expect(screen.getByText(/Rested on 3 existing rules/)).toBeInTheDocument();
    // A chip that navigates away costs the reviewer their place in the queue.
    expect(container.querySelector("a")).toBeNull();
    expect(screen.queryByText(/atom_1/)).not.toBeInTheDocument();
  });

  it("says 'rule' for one", () => {
    render(<CaptureEvidence evidence={{ atomIds: ["atom_1"] }} />);

    expect(screen.getByText(/Rested on 1 existing rule\b/)).toBeInTheDocument();
  });

  it("says nothing about rules when none were cited", () => {
    render(<CaptureEvidence evidence={{ snippets: ["a quote"] }} />);

    expect(screen.queryByText(/Rested on/)).not.toBeInTheDocument();
  });

  // a rule a person stated carries their own
  // words, and those words are the quote the rule rests on.
  describe("a rule a person stated", () => {
    it("shows their words and who said them, when", () => {
      render(
        <CaptureEvidence
          evidence={{ statedBy: "we always run the tests before committing" }}
          saidBy="Maya R."
          saidOn="2026-10-06T09:00:00.000Z"
        />,
      );

      expect(
        screen.getByText(/we always run the tests before committing/),
      ).toBeInTheDocument();
      expect(screen.getByText("said by Maya R. on Oct 6")).toBeInTheDocument();
    });

    it("does not say the agent cited no quote, when the person's words are the quote", () => {
      render(
        <CaptureEvidence
          evidence={{
            statedBy: "we always run the tests before committing",
            files: ["package.json"],
          }}
          saidBy="Maya R."
        />,
      );

      expect(screen.queryByText(/cited no quote/i)).not.toBeInTheDocument();
      expect(screen.getByText("package.json")).toBeInTheDocument();
    });

    it("says someone rather than naming nobody", () => {
      render(
        <CaptureEvidence
          evidence={{ statedBy: "we always run the tests before committing" }}
        />,
      );

      expect(screen.getByText(`said by ${UNNAMED_PERSON}`)).toBeInTheDocument();
    });
  });
});
