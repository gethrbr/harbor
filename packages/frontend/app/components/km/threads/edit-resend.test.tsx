import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import type { AgentThread, ChatLine } from "./model";
import { editableText, lastPrompt, ThreadView } from "./thread-view";
import type { LiveRun } from "./use-thread-run";

function message(role: "user" | "agent", text: string): ChatLine {
  return { kind: "message", message: { role, text, at: null } };
}

function live(prompt: string): LiveRun {
  return {
    prompt,
    sentAt: "2026-12-10T11:00:00.000Z",
    running: true,
    parts: [],
    error: null,
  };
}

describe("editableText", () => {
  it("leaves the image marks behind, since the images do not come along", () => {
    expect(editableText("[Image #1] look at this\n[Image #2]")).toBe(
      "look at this",
    );
    expect(editableText("  plain words  ")).toBe("plain words");
  });
});

describe("lastPrompt", () => {
  it("is your last message, skipping the agent's and empty ones", () => {
    const lines = [
      message("user", "first"),
      message("agent", "done"),
      message("user", "second"),
      message("user", "[Image #1]"),
      message("agent", "ok"),
    ];
    expect(lastPrompt(lines, null)).toBe("second");
  });

  it("is the words being answered when a run is live", () => {
    expect(lastPrompt([message("user", "older")], live("newer"))).toBe("newer");
  });

  it("is null when you never wrote", () => {
    expect(lastPrompt([message("agent", "hi")], null)).toBeNull();
  });
});

function renderBox(
  props: Partial<React.ComponentProps<typeof ReplyBox>> = {},
): ReturnType<typeof render> {
  return render(
    <ReplyBox
      placeholder="Message Claude Code…"
      label="Send to Claude Code"
      hint={null}
      busy={false}
      onSubmit={vi.fn().mockResolvedValue(true)}
      {...props}
    />,
  );
}

const box = (): HTMLElement =>
  screen.getByRole("textbox", { name: "Message Claude Code…" });

describe("ReplyBox recall", () => {
  it("Up in the empty box brings back your last message", () => {
    renderBox({ recall: "fix the login" });
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(box()).toHaveValue("fix the login");
  });

  it("Up does not bring back the message an answer is running on", () => {
    renderBox({ recall: "they look ai slop", busy: true });
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(box()).toHaveValue("");
  });

  it("Up does nothing over words already in the box, or with a modifier", () => {
    renderBox({ recall: "fix the login" });
    fireEvent.change(box(), { target: { value: "new words" } });
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(box()).toHaveValue("new words");
    fireEvent.change(box(), { target: { value: "" } });
    fireEvent.keyDown(box(), { key: "ArrowUp", shiftKey: true });
    expect(box()).toHaveValue("");
  });

  it("words handed in fill the box and take the cursor, each time", () => {
    const { rerender } = renderBox();
    rerender(
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send to Claude Code"
        hint={null}
        busy={false}
        onSubmit={vi.fn()}
        draft={{ text: "try again" }}
      />,
    );
    expect(box()).toHaveValue("try again");
    expect(document.activeElement).toBe(box());
    fireEvent.change(box(), { target: { value: "" } });
    rerender(
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send to Claude Code"
        hint={null}
        busy={false}
        onSubmit={vi.fn()}
        draft={{ text: "try again" }}
      />,
    );
    expect(box()).toHaveValue("try again");
  });

  it("a disabled box takes no words", () => {
    renderBox({ disabled: true, draft: { text: "nope" } });
    expect(box()).toHaveValue("");
  });
});

const THREAD: AgentThread = {
  id: "t1",
  vendor: "claude",
  originUrl: null,
  repo: "harbor",
  branch: "main",
  cwd: "/Users/me/harbor",
  at: "2026-12-10T11:10:00.000Z",
  prompts: [{ text: "fix the login", at: "2026-12-10T11:00:00.000Z" }],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

function renderView(disabledReason: string | null): void {
  // ThreadView reads its turns through React Query.
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ThreadView
        thread={THREAD}
        title="Login bug"
        lines={[
          message("user", "[Image #1] fix the login"),
          message("agent", "Fixed."),
        ]}
        note={null}
        live={null}
        composer={{
          disabledReason,
          hint: null,
          send: vi.fn().mockResolvedValue(true),
        }}
      />
      ,
    </QueryClientProvider>,
  );
}

describe("ThreadView edit and resend", () => {
  it("shows the name you gave the thread", () => {
    renderView(null);
    expect(
      screen.getByRole("heading", { name: "Login bug" }),
    ).toBeInTheDocument();
  });

  it("puts one of your messages back in the box to send again", async () => {
    renderView(null);
    fireEvent.click(screen.getByRole("button", { name: /Edit and resend/ }));
    // The box names the chat's project too, so you know where you type.
    const reply = screen.getByRole("textbox", {
      name: "Message Claude Code in harbor…",
    });
    await waitFor(() => expect(reply).toHaveValue("fix the login"));
  });

  it("offers no Edit where nothing can be sent", () => {
    renderView("Restart Harbor to write to the agent from here.");
    expect(
      screen.queryByRole("button", { name: /Edit and resend/ }),
    ).not.toBeInTheDocument();
  });
});
