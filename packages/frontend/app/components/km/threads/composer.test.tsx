import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ReplyBox, ModePicker } from "./composer";

function setup(props: Partial<React.ComponentProps<typeof ReplyBox>> = {}): {
  onSubmit: ReturnType<typeof vi.fn>;
  onStop: ReturnType<typeof vi.fn>;
} {
  const onSubmit = vi.fn().mockResolvedValue(true);
  const onStop = vi.fn();
  render(
    <ReplyBox
      placeholder="Message Claude Code…"
      label="Send to Claude Code"
      hint={null}
      busy={false}
      onSubmit={onSubmit}
      onStop={onStop}
      {...props}
    />,
  );
  return { onSubmit, onStop };
}

const box = (): HTMLElement =>
  screen.getByRole("textbox", { name: "Message Claude Code…" });

describe("ReplyBox keys", () => {
  it("sends on Cmd+Enter and on Ctrl+Enter too", async () => {
    const { onSubmit } = setup();
    fireEvent.change(box(), { target: { value: "fix the build" } });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith("fix the build");
    await waitFor(() => expect(box()).toHaveValue(""));

    fireEvent.change(box(), { target: { value: "and the tests" } });
    fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenLastCalledWith("and the tests");
  });

  it("keeps a message too long to send in the box, says why, and never steers it", () => {
    const onSteer = vi.fn().mockResolvedValue(true);
    const { onSubmit } = setup({ busy: true, onSteer, queue: null });
    const long = "x".repeat(20_001);
    fireEvent.change(box(), { target: { value: long } });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true, shiftKey: true });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    expect(onSteer).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(box()).toHaveValue(long);
    expect(screen.getByText(/at most 20,000/)).toBeInTheDocument();
  });

  it("empties the box the moment you send, before the agent has started", async () => {
    let finish: (taken: boolean) => void = () => undefined;
    const onSubmit = vi.fn(
      () => new Promise<boolean>((done) => (finish = done)),
    );
    setup({ onSubmit });
    fireEvent.change(box(), { target: { value: "send to the leads" } });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    expect(box()).toHaveValue("");
    await act(async () => finish(true));
    expect(box()).toHaveValue("");
  });

  it("gives the words back when the send is refused", async () => {
    setup({ onSubmit: vi.fn().mockResolvedValue(false) });
    fireEvent.change(box(), { target: { value: "send to the leads" } });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    await waitFor(() => expect(box()).toHaveValue("send to the leads"));
  });

  it("does not send while a word is still being composed (IME)", () => {
    const { onSubmit } = setup();
    fireEvent.change(box(), { target: { value: "にほん" } });
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Escape stops the agent while it answers", () => {
    const { onStop } = setup({ busy: true });
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("pages the chat from the box, and Cmd+Up and Cmd+Down go to its ends", () => {
    setup();
    const chat = document.createElement("div");
    chat.setAttribute("data-find-scroller", "");
    Object.defineProperty(chat, "clientHeight", { value: 100 });
    Object.defineProperty(chat, "scrollHeight", { value: 1000 });
    chat.scrollTop = 900;
    document.body.append(chat);
    fireEvent.keyDown(box(), { key: "PageUp" });
    expect(chat.scrollTop).toBe(815);
    fireEvent.keyDown(box(), { key: "ArrowUp", metaKey: true });
    expect(chat.scrollTop).toBe(0);
    fireEvent.keyDown(box(), { key: "ArrowDown", metaKey: true });
    expect(chat.scrollTop).toBe(1000);
    // With two lines, Cmd+Up moves the cursor instead.
    fireEvent.change(box(), { target: { value: "one\ntwo" } });
    fireEvent.keyDown(box(), { key: "ArrowUp", metaKey: true });
    expect(chat.scrollTop).toBe(1000);
    chat.remove();
  });

  it("Escape does nothing when nothing runs", () => {
    const { onStop } = setup();
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(onStop).not.toHaveBeenCalled();
  });
});

describe("ReplyBox's button", () => {
  it("is off with nothing to send, on with words", () => {
    setup();
    const send = screen.getByRole("button", { name: "Send to Claude Code" });
    expect(send).toBeDisabled();
    fireEvent.change(box(), { target: { value: "hello" } });
    expect(send).toBeEnabled();
  });

  it("says it is sending, and cannot send twice, until the words are taken", async () => {
    let take: (taken: boolean) => void = () => undefined;
    const onSubmit = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          take = resolve;
        }),
    );
    setup({ onSubmit });
    fireEvent.change(box(), { target: { value: "hello" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    const send = screen.getByRole("button", { name: "Send to Claude Code" });
    await waitFor(() => expect(send).toHaveAttribute("aria-busy", "true"));
    expect(send).toBeDisabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledOnce();
    await act(async () => take(true));
    expect(send).not.toHaveAttribute("aria-busy");
    expect(box()).toHaveValue("");
  });

  it("is the same button as Stop while the agent answers, and Stop stops", () => {
    const { onStop } = setup({ busy: true });
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(stop).toHaveAttribute("type", "button");
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("is a spinner, not Stop, when the run cannot be stopped", () => {
    render(
      <ReplyBox
        placeholder="Add a rule…"
        label="Save the rule"
        hint={null}
        busy
        onSubmit={() => Promise.resolve(true)}
      />,
    );
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Save the rule" }),
    ).toBeDisabled();
  });
});

describe("ReplyBox's placeholder", () => {
  it("shows the new agent's words when the agent changes", async () => {
    const { rerender } = render(
      <ReplyBox
        placeholder="Ask Claude Code to build, fix or explain…"
        label="Start"
        hint={null}
        busy={false}
        onSubmit={() => Promise.resolve(true)}
      />,
    );
    rerender(
      <ReplyBox
        placeholder="Ask Codex to build, fix or explain…"
        label="Start"
        hint={null}
        busy={false}
        onSubmit={() => Promise.resolve(true)}
      />,
    );
    expect(
      screen.getByRole("textbox", {
        name: "Ask Codex to build, fix or explain…",
      }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByText("Ask Claude Code to build, fix or explain…"),
      ).toBeNull(),
    );
  });
});

describe("ModePicker", () => {
  it("names the mode in Harbor's words and moves with the arrow keys", async () => {
    const onMode = vi.fn();
    render(<ModePicker mode="ask" onMode={onMode} />);
    fireEvent.click(
      screen.getByRole("button", { name: "What the agent may do: Look only" }),
    );
    const group = await screen.findByRole("radiogroup", {
      name: "What the agent may do",
    });
    expect(screen.getByRole("radio", { name: "Look only" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.keyDown(group, { key: "ArrowDown" });
    expect(onMode).toHaveBeenLastCalledWith("plan");
    fireEvent.keyDown(group, { key: "ArrowUp" });
    expect(onMode).toHaveBeenLastCalledWith("full");
  });

  it("picks with the number keys and with a click", async () => {
    const onMode = vi.fn();
    render(<ModePicker mode="ask" onMode={onMode} />);
    fireEvent.click(screen.getByRole("button", { name: /Look only/ }));
    const group = await screen.findByRole("radiogroup");
    fireEvent.keyDown(group, { key: "4" });
    expect(onMode).toHaveBeenLastCalledWith("full");
    fireEvent.keyDown(group, { key: "2" });
    expect(onMode).toHaveBeenLastCalledWith("plan");
    fireEvent.click(screen.getByRole("radio", { name: "Edit here" }));
    expect(onMode).toHaveBeenLastCalledWith("edits");
  });

  it("offers Plan first for an agent Harbor can run in plan mode", async () => {
    render(<ModePicker mode="plan" onMode={() => undefined} vendor="codex" />);
    fireEvent.click(
      screen.getByRole("button", { name: "What the agent may do: Plan first" }),
    );
    expect(
      await screen.findByRole("radio", { name: "Plan first" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  it("never claims plan mode for an agent that cannot do it", async () => {
    render(
      <ModePicker mode="plan" onMode={() => undefined} vendor="mystery" />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "What the agent may do: Look only" }),
    );
    await screen.findByRole("radiogroup");
    expect(screen.queryByRole("radio", { name: "Plan first" })).toBeNull();
  });

  it("keeps Run anything grey like the other modes", () => {
    render(<ModePicker mode="full" onMode={() => undefined} />);
    expect(
      screen.getByRole("button", {
        name: "What the agent may do: Run anything",
      }).className,
    ).not.toContain("text-status-warning");
  });
});
