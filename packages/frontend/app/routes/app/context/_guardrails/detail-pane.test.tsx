import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RemedyCommand, WithCode } from "./detail-pane";

describe("WithCode", () => {
  // The library pane showed "exactly as `rm -rf` would" with its backticks.
  it("sets backtick spans as code and shows no backticks", () => {
    const { container } = render(
      <p>
        <WithCode text="Takes them out exactly as `rm -rf` would, one `mv` from undone." />
      </p>,
    );
    const codes = [...container.querySelectorAll("code")].map(
      (code) => code.textContent,
    );
    expect(codes).toEqual(["rm -rf", "mv"]);
    expect(container.textContent).toBe(
      "Takes them out exactly as rm -rf would, one mv from undone.",
    );
    // A command is never broken across two lines.
    expect(container.querySelector("code")).toHaveClass("whitespace-nowrap");
  });
});

describe("RemedyCommand", () => {
  // The library pane showed `mv {{targets}} "$D"` raw, which read as a bug.
  it("shows {{targets}} as <files> and says what it stands for", () => {
    const { container } = render(
      <RemedyCommand run={'D=$(mktemp -d) && mv {{targets}} "$D"'} />,
    );
    expect(container.querySelector("code")?.textContent).toBe(
      'D=$(mktemp -d) && mv <files> "$D"',
    );
    expect(container.textContent).not.toContain("{{");
    expect(container.querySelector("p")?.textContent).toMatch(
      /<files> is filled in with the paths/,
    );
  });

  it("adds no line when the command has no placeholder", () => {
    const { container } = render(<RemedyCommand run="git stash push -u" />);
    expect(container.querySelector("code")?.textContent).toBe(
      "git stash push -u",
    );
    expect(container.querySelector("p")).toBeNull();
  });
});
