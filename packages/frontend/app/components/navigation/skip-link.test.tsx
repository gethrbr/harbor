import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MAIN_CONTENT_ID } from "@/lib/page-focus";

import { SkipLink } from "./skip-link";

const renderShell = () =>
  render(
    <>
      <SkipLink />
      <nav>
        <a href="/home">Home</a>
      </nav>
      <main id={MAIN_CONTENT_ID}>
        <h1>Knowledge</h1>
      </main>
    </>,
  );

describe("SkipLink", () => {
  it("points at the shell's <main>", () => {
    renderShell();

    expect(
      screen.getByRole("link", { name: "Skip to content" }),
    ).toHaveAttribute("href", `#${MAIN_CONTENT_ID}`);
  });

  it("moves focus to the <main> without writing a hash into the URL", () => {
    renderShell();
    const before = window.location.hash;

    fireEvent.click(screen.getByRole("link", { name: "Skip to content" }));

    expect(document.activeElement).toBe(screen.getByRole("main"));
    expect(window.location.hash).toBe(before);
  });

  it("stays out of sight until it has focus", () => {
    renderShell();
    const classes = screen
      .getByRole("link", { name: "Skip to content" })
      .className.split(/\s+/);

    expect(classes).toContain("sr-only");
    expect(classes).toContain("focus:not-sr-only");
  });
});
