import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ChatHeaderMeta, ChatHeaderMore } from "./chat-header-meta";

const BRANCH = {
  name: "feat/lynx-agent",
  title: "On feat/lynx-agent",
  worktree: false,
};

function openMenu(): void {
  const trigger = screen.getByRole("button", { name: "More about this chat" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
}

describe("the chat header", () => {
  it("names the chat as its heading and shows the branch and the tally whole", () => {
    render(
      <ChatHeaderMeta
        agentId={null}
        name="Fix the login"
        branch={BRANCH}
        tally="Rules sent 3 times"
      />,
    );
    expect(screen.getByRole("heading", { name: "Fix the login" })).toBeTruthy();
    // Whole or not at all: the tally never truncates to a stub.
    const tally = screen.getByText("Rules sent 3 times");
    expect(tally.className).toContain("whitespace-nowrap");
    expect(tally.className).not.toContain("truncate");
  });

  it("keeps the branch and the tally in the ... menu, whatever the header shows", async () => {
    render(<ChatHeaderMore branch={BRANCH} tally="Rules sent 3 times" />);
    openMenu();
    expect(await screen.findByText("Rules sent 3 times")).toBeTruthy();
    expect(screen.getByText("feat/lynx-agent")).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "Copy branch name" }),
    ).toBeTruthy();
  });

  it("has no menu when there is nothing to put in it", () => {
    const { container } = render(<ChatHeaderMore branch={null} tally={null} />);
    expect(container.innerHTML).toBe("");
  });
});
