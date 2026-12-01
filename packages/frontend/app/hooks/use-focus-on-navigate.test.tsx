import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { describe, expect, it } from "vitest";

import { MAIN_CONTENT_ID } from "@/lib/page-focus";

import { useFocusOnNavigate } from "./use-focus-on-navigate";

/** The sidebar: a link outside the page, as in the shell. */
function Rail() {
  const navigate = useNavigate();
  return (
    <nav>
      <button onClick={() => navigate("/knowledge")}>to knowledge</button>
      <button onClick={() => navigate("/canvas")}>to canvas</button>
      <button onClick={() => navigate("/knowledge?edit=abc")}>
        open drawer
      </button>
      <input aria-label="composer" />
    </nav>
  );
}

/** One route module across a `:param`, whose own link survives the change. */
function Selection() {
  const navigate = useNavigate();
  return (
    <>
      <h1>Sources</h1>
      <button onClick={() => navigate("/sources/github")}>github</button>
    </>
  );
}

function Shell() {
  useFocusOnNavigate();
  return (
    <>
      <Rail />
      <main id={MAIN_CONTENT_ID}>
        <Routes>
          <Route path="/home" element={<h1>Home</h1>} />
          <Route path="/knowledge" element={<h1>Knowledge</h1>} />
          <Route path="/canvas" element={<div>no heading here</div>} />
          <Route path="/sources/:source" element={<Selection />} />
        </Routes>
      </main>
    </>
  );
}

const renderShell = (initial = "/home") =>
  render(
    <MemoryRouter initialEntries={[initial]}>
      <Shell />
    </MemoryRouter>,
  );

/** Focus the control first, as a keyboard user's Enter would find it. */
const press = (element: HTMLElement) => {
  element.focus();
  fireEvent.click(element);
};

describe("useFocusOnNavigate", () => {
  it("moves focus to the new page's <h1>", () => {
    renderShell();

    press(screen.getByText("to knowledge"));

    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Knowledge" }),
    );
  });

  it("falls back to the <main>, a tab stop only while it holds focus", () => {
    renderShell();

    press(screen.getByText("to canvas"));

    const main = screen.getByRole("main");
    expect(document.activeElement).toBe(main);
    expect(main.getAttribute("tabindex")).toBe("-1");

    main.blur();
    expect(main.hasAttribute("tabindex")).toBe(false);
  });

  it("does not move focus on the first render", () => {
    renderShell();

    expect(document.activeElement).toBe(document.body);
  });

  it("does not move focus when only the query string changes", () => {
    renderShell("/knowledge");
    const drawer = screen.getByText("open drawer");

    press(drawer);

    expect(document.activeElement).toBe(drawer);
  });

  it("leaves the caret in a field that is still on screen", () => {
    renderShell();
    const composer = screen.getByLabelText("composer");
    const navigate = screen.getByText("to knowledge");

    composer.focus();
    fireEvent.click(navigate);

    expect(document.activeElement).toBe(composer);
  });

  it("leaves focus on a control the new route kept", () => {
    renderShell("/sources/slack");
    const github = screen.getByText("github");

    press(github);

    expect(document.activeElement).toBe(github);
  });
});
