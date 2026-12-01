import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppPageTitle } from "./app-page-title";

describe("AppPageTitle", () => {
  it("renders the one <h1>, focusable by script and out of the tab order", () => {
    render(<AppPageTitle title="Knowledge" />);
    const heading = screen.getByRole("heading", {
      level: 1,
      name: "Knowledge",
    });

    expect(heading).toHaveAttribute("tabindex", "-1");
    heading.focus();
    expect(document.activeElement).toBe(heading);
  });

  it("draws no focus ring on it", () => {
    render(<AppPageTitle title="Knowledge" />);

    expect(screen.getByRole("heading", { level: 1 })).toHaveClass(
      "outline-none",
    );
  });
});
