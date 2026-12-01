import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { ContextAtomOwner } from "@/lib/api/conventions";
import { REVERIFY_CADENCE_DAYS } from "@/lib/knowledge-freshness";

import { VerificationSection } from "./verification-section";

const daysAgo = (n: number): string =>
  new Date(Date.now() - n * 86_400_000).toISOString();

const OVERDUE = REVERIFY_CADENCE_DAYS + 110;
const FRESH = 10;

const owner: ContextAtomOwner = {
  id: "usr_maya",
  name: "Maya R.",
  email: "maya@acme.com",
  avatar: null,
};

describe("VerificationSection", () => {
  it("shows 'last verified Nd ago' when overdue and previously reviewed", () => {
    render(
      <VerificationSection
        lastReviewedAt={daysAgo(OVERDUE)}
        createdAt={daysAgo(OVERDUE + 50)}
        category={null}
        owner={owner}
      />,
    );
    expect(
      screen.getByText(/Needs review · last verified \d+d ago/),
    ).toBeInTheDocument();
  });

  it("shows 'unverified for Nd' when overdue and never reviewed", () => {
    render(
      <VerificationSection
        lastReviewedAt={null}
        createdAt={daysAgo(OVERDUE)}
        category={null}
        owner={null}
      />,
    );
    expect(
      screen.getByText(/Needs review · unverified for \d+d/),
    ).toBeInTheDocument();
  });

  it("credits the owner when verified within cadence", () => {
    render(
      <VerificationSection
        lastReviewedAt={daysAgo(FRESH)}
        createdAt={daysAgo(OVERDUE)}
        category={null}
        owner={owner}
      />,
    );
    expect(
      screen.getByText(/Verified by Maya R\. · \d+d ago/),
    ).toBeInTheDocument();
  });

  it("omits the owner credit when there is no owner", () => {
    render(
      <VerificationSection
        lastReviewedAt={daysAgo(FRESH)}
        createdAt={daysAgo(OVERDUE)}
        category={null}
        owner={null}
      />,
    );
    const line = screen.getByText(/Verified · \d+d ago/);
    expect(line).toBeInTheDocument();
    expect(line.textContent).not.toMatch(/by/);
  });

  it("shows 'Current · added Nd ago' for a fresh, never-reviewed atom", () => {
    render(
      <VerificationSection
        lastReviewedAt={null}
        createdAt={daysAgo(FRESH)}
        category={null}
        owner={null}
      />,
    );
    expect(screen.getByText(/Current · added \d+d ago/)).toBeInTheDocument();
  });

  it("offers no Mark reviewed button: the line is a reading", () => {
    render(
      <VerificationSection
        lastReviewedAt={daysAgo(OVERDUE)}
        createdAt={daysAgo(OVERDUE)}
        category={null}
        owner={owner}
      />,
    );
    expect(screen.getByText(/Needs review/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
