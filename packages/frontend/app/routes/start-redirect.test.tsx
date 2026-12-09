// `/start`: the Get started checklist is gone, so an old link opens To fix.
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import StartRedirect from "./start-redirect";

describe("the old Get started address", () => {
  it("opens To fix", () => {
    render(
      <MemoryRouter initialEntries={["/start"]}>
        <Routes>
          <Route path="/start" element={<StartRedirect />} />
          <Route path="/fix" element={<p>To fix page</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("To fix page")).toBeInTheDocument();
  });
});
