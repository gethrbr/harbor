import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  continueText,
  type LeftOff,
  LeftOffCard,
  leftOffAgo,
  nextOpenStep,
} from "./left-off-card";
import type { LeftOffChat } from "./model";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");

const chats: LeftOffChat[] = [
  {
    vendor: "claude-code",
    sessionId: "s1",
    at: "2026-12-11T09:00:00.000Z",
    title: "Move billing to the new client",
    summary:
      "Billing runs on the new client now. The retry test still fails on CI.",
    summaryFrom: "reply",
  },
  {
    vendor: "codex",
    sessionId: "s2",
    at: "2026-12-10T10:00:00.000Z",
    title: "Fix the flaky upload test",
    summary: "run it 20 times",
    summaryFrom: "asks",
  },
];

const BLOCK =
  '<left_off>\n- 3h ago, Claude Code: "Move billing to the new client". Its last reply began: Billing runs on the new client now.\n</left_off>';
const leftOff: LeftOff = { chats, block: BLOCK };

function card(
  props: Partial<React.ComponentProps<typeof LeftOffCard>> = {},
): ReturnType<typeof render> {
  return render(
    <LeftOffCard
      agent="Claude Code"
      folder="/Users/me/code/widgets"
      leftOff={leftOff}
      carry
      onCarry={() => undefined}
      now={NOW}
      {...props}
    />,
  );
}

describe("leftOffAgo", () => {
  it("says how long ago in plain words", () => {
    expect(leftOffAgo("2026-12-11T11:59:30.000Z", NOW)).toBe("just now");
    expect(leftOffAgo("2026-12-11T11:48:00.000Z", NOW)).toBe("12 min ago");
    expect(leftOffAgo("2026-12-11T09:00:00.000Z", NOW)).toBe("3h ago");
    expect(leftOffAgo("2026-12-10T10:00:00.000Z", NOW)).toBe("yesterday");
    expect(leftOffAgo("2026-12-07T12:00:00.000Z", NOW)).toBe("4 days ago");
  });
});

describe("LeftOffCard", () => {
  it("says what it does: the agent starts knowing these chats", () => {
    card();
    expect(
      screen.getByText(
        "Claude Code starts knowing your last 2 chats in widgets",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Included")).toBeTruthy();
    expect(
      screen.getByRole("switch", {
        name: "Send your last 2 chats in widgets to Claude Code",
      }),
    ).toBeTruthy();
  });

  it("lists each chat: title, the start of its last reply, and when", () => {
    card();
    const rows = within(
      screen.getByRole("region", { name: "Where you left off" }),
    ).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(
      within(rows[0]!).getByText("Move billing to the new client"),
    ).toBeTruthy();
    expect(
      within(rows[0]!).getByText(
        "Billing runs on the new client now. The retry test still fails on CI.",
      ),
    ).toBeTruthy();
    expect(within(rows[0]!).getByText("3h ago")).toBeTruthy();
    expect(
      within(rows[1]!).getByText("Last asked: run it 20 times"),
    ).toBeTruthy();
  });

  it("switching it off says the agent starts without them", () => {
    const onCarry = vi.fn();
    const { rerender } = card({ onCarry });
    fireEvent.click(screen.getByRole("switch"));
    expect(onCarry).toHaveBeenCalledWith(false);
    rerender(
      <LeftOffCard
        agent="Claude Code"
        folder="/Users/me/code/widgets"
        leftOff={leftOff}
        carry={false}
        onCarry={onCarry}
        now={NOW}
      />,
    );
    expect(
      screen.getByText(
        "Claude Code starts without your last 2 chats in widgets",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Left out")).toBeTruthy();
  });

  it('"See what it gets" shows the exact text the agent gets', () => {
    card();
    fireEvent.click(screen.getByRole("button", { name: "See what it gets" }));
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText("What Claude Code gets with your first message"),
    ).toBeTruthy();
    expect(dialog.querySelector("pre")?.textContent).toBe(BLOCK);
  });

  it("shows nothing with no earlier chats, and no preview without the text", () => {
    const { container, unmount } = card({
      leftOff: { chats: [], block: null },
    });
    expect(container.innerHTML).toBe("");
    unmount();
    card({ leftOff: { chats, block: null } });
    expect(
      screen.queryByRole("button", { name: "See what it gets" }),
    ).toBeNull();
  });

  describe("the newest chat's work", () => {
    const working: LeftOffChat = {
      ...chats[0]!,
      plan: [
        { text: "Find where the receipt line comes from", done: true },
        { text: "Fix the failing receipt test", done: true },
        {
          text: "Check the receipt in the real app, light and dark",
          done: false,
        },
      ],
      files: ["receipt.tsx", "receipt.test.tsx"],
      open: 1,
    };
    const withWork: LeftOff = {
      chats: [
        working,
        {
          ...chats[1]!,
          plan: [{ text: "Hidden", done: false }],
          files: ["upload.ts"],
          open: 1,
        },
      ],
      block: BLOCK,
    };

    it("shows its plan, done steps struck through, and the files it changed", () => {
      card({ leftOff: withWork });
      const plan = screen.getByRole("list", { name: "Its plan" });
      const steps = within(plan).getAllByRole("listitem");
      expect(steps.map((step) => step.textContent)).toEqual([
        "Done: Find where the receipt line comes from",
        "Done: Fix the failing receipt test",
        "Open: Check the receipt in the real app, light and dark",
      ]);
      expect(
        within(steps[0]!).getByText("Find where the receipt line comes from")
          .className,
      ).toContain("line-through");
      expect(
        within(steps[2]!).getByText(
          "Check the receipt in the real app, light and dark",
        ).className,
      ).not.toContain("line-through");
      expect(screen.getByText("receipt.tsx · receipt.test.tsx")).toBeTruthy();
      // Only the newest chat shows its work: the card stays short.
      expect(screen.getAllByRole("list", { name: "Its plan" })).toHaveLength(1);
      expect(screen.queryByText("upload.ts")).toBeNull();
    });

    it('"Continue the open step" puts that step in the box', () => {
      const onContinue = vi.fn();
      card({ leftOff: withWork, onContinue });
      fireEvent.click(
        screen.getByRole("button", { name: "Continue the open step" }),
      );
      expect(onContinue).toHaveBeenCalledWith(
        "Continue: Check the receipt in the real app, light and dark",
      );
    });

    it("offers no Continue with every step done, nor where the box cannot take it", () => {
      const done: LeftOff = {
        chats: [
          { ...working, plan: [{ text: "All of it", done: true }], open: 0 },
        ],
        block: BLOCK,
      };
      const { unmount } = card({ leftOff: done, onContinue: vi.fn() });
      expect(
        screen.queryByRole("button", { name: "Continue the open step" }),
      ).toBeNull();
      unmount();
      card({ leftOff: withWork });
      expect(
        screen.queryByRole("button", { name: "Continue the open step" }),
      ).toBeNull();
    });

    it("an older app's chat has no plan and no files", () => {
      expect(nextOpenStep(chats[0])).toBeNull();
      expect(nextOpenStep(undefined)).toBeNull();
      expect(nextOpenStep(working)).toBe(
        "Check the receipt in the real app, light and dark",
      );
      expect(continueText("Sign the build")).toBe("Continue: Sign the build");
    });
  });
});
