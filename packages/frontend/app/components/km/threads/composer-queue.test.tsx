import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import { ComposerHelpContext } from "./composer-help";
import { linkedAgent } from "./new-chat";
import type { QueueView } from "./use-thread-run";

let blobs = 0;
beforeAll(() => {
  // Thumbnails need an address; jsdom has no object URLs.
  URL.createObjectURL = () => `blob:thumb-${(blobs += 1)}`;
  URL.revokeObjectURL = () => undefined;
});

const thumb = (name: string): HTMLElement => screen.getByRole("img", { name });

function png(name: string): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, {
    type: "image/png",
  });
}

function queueOf(texts: string[], paused: string | null = null): QueueView {
  return {
    items: texts.map((text, index) => ({
      id: `q${index}`,
      text,
      images: [],
      mode: "ask",
      model: null,
    })),
    paused,
    remove: vi.fn(),
    move: vi.fn(),
    edit: vi.fn(),
    hold: vi.fn(),
    sendNow: vi.fn(),
    resume: vi.fn(),
  };
}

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
      agent="Claude Code"
      onSubmit={onSubmit}
      onStop={onStop}
      {...props}
    />,
  );
  return { onSubmit, onStop };
}

const box = (): HTMLElement =>
  screen.getByRole("textbox", { name: "Message Claude Code…" });

function paste(files: File[]): void {
  fireEvent.paste(box(), {
    clipboardData: { files, items: [], types: ["Files"] },
  });
}

describe("ReplyBox while the agent answers, with a queue", () => {
  it("stays open: Enter queues the words, and the key reads Queue", async () => {
    const { onSubmit, onStop } = setup({ busy: true, queue: null });
    expect(box()).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    fireEvent.change(box(), { target: { value: "then run the tests" } });
    expect(screen.getByRole("button", { name: "Queue" })).toBeEnabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("then run the tests");
    await waitFor(() => expect(box()).toHaveValue(""));
    expect(onStop).not.toHaveBeenCalled();
  });

  it("Escape still stops the agent with words in the box", () => {
    const { onStop } = setup({ busy: true, queue: null });
    fireEvent.change(box(), { target: { value: "half typed" } });
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("without a queue nothing can be sent while it answers, as before", () => {
    const { onSubmit } = setup({ busy: true });
    fireEvent.change(box(), { target: { value: "x" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Cmd+Shift+Enter with nothing typed sends the first waiting message now", () => {
    const queue = queueOf(["second", "third"]);
    const { onSubmit } = setup({ busy: true, queue });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true, shiftKey: true });
    expect(queue.sendNow).toHaveBeenCalledWith("q0");
    fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true, shiftKey: true });
    expect(queue.sendNow).toHaveBeenCalledTimes(2);
    // Words typed go first, as before: these keys send them, not the line.
    fireEvent.change(box(), { target: { value: "new" } });
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true, shiftKey: true });
    expect(queue.sendNow).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows the waiting messages over the box, with Send now, remove and edit", () => {
    const queue = queueOf(["second", "third"]);
    setup({ busy: true, queue });
    const upNext = screen.getByRole("region", { name: "Up next" });
    expect(upNext).toHaveTextContent("second");
    expect(upNext).toHaveTextContent("Goes when Claude Code is done");
    fireEvent.click(screen.getAllByRole("button", { name: "Send now" })[1]!);
    expect(queue.sendNow).toHaveBeenCalledWith("q1");
    fireEvent.click(screen.getByRole("button", { name: 'Remove "second"' }));
    expect(queue.remove).toHaveBeenCalledWith("q0");
    fireEvent.click(screen.getByRole("button", { name: 'Edit "third"' }));
    // Held while open, so its turn cannot send the old words.
    expect(queue.hold).toHaveBeenLastCalledWith("q1");
    const field = screen.getByRole("textbox", {
      name: "Edit the waiting message",
    });
    fireEvent.change(field, { target: { value: "third, changed" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(queue.edit).toHaveBeenCalledWith("q1", "third, changed");
    // Let go only once the new words are in.
    expect(queue.hold).toHaveBeenLastCalledWith(null);
    const order = (fn: unknown): number =>
      (
        fn as { mock: { invocationCallOrder: number[] } }
      ).mock.invocationCallOrder.at(-1) ?? 0;
    expect(order(queue.edit)).toBeLessThan(order(queue.hold));
  });

  it("moves a waiting message with the arrow keys on its grip", () => {
    const queue = queueOf(["one", "two"]);
    setup({ busy: true, queue });
    const grip = screen.getByRole("button", { name: /Move "one"/ });
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    expect(queue.move).toHaveBeenCalledWith("q0", 1);
    fireEvent.keyDown(grip, { key: "ArrowUp" });
    expect(queue.move).toHaveBeenCalledTimes(1);
  });

  it("a paused line says why and offers Resume", () => {
    const queue = queueOf(["second"], "You stopped Claude Code.");
    setup({ queue });
    expect(screen.getByRole("status")).toHaveTextContent(
      "You stopped Claude Code. The line is paused.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(queue.resume).toHaveBeenCalledOnce();
  });
});

describe("ReplyBox images", () => {
  it("keeps a chat's pasted images when its box is drawn again, and only in that chat", () => {
    const boxFor = (draftKey: string): React.ReactElement => (
      <ComposerHelpContext.Provider
        value={{ draftKey, vendor: "claude", cwd: "/w" }}
      >
        <ReplyBox
          placeholder="Message Claude Code…"
          label="Send to Claude Code"
          hint={null}
          busy={false}
          agent="Claude Code"
          onSubmit={vi.fn().mockResolvedValue(true)}
          onStop={vi.fn()}
        />
      </ComposerHelpContext.Provider>
    );
    const first = render(boxFor("chat-a"));
    fireEvent.paste(
      screen.getByRole("combobox", { name: "Message Claude Code…" }),
      {
        clipboardData: {
          files: [png("kept.png")],
          items: [],
          types: ["Files"],
        },
      },
    );
    expect(thumb("kept.png")).toBeInTheDocument();
    first.unmount();
    const other = render(boxFor("chat-b"));
    expect(screen.queryByRole("img", { name: "kept.png" })).toBeNull();
    other.unmount();
    render(boxFor("chat-a"));
    expect(thumb("kept.png")).toBeInTheDocument();
  });

  it("takes pasted images as thumbnails, and sends them with the words", async () => {
    const { onSubmit } = setup();
    paste([png("shot.png")]);
    expect(thumb("shot.png")).toHaveAttribute(
      "src",
      expect.stringMatching(/^blob:/),
    );
    fireEvent.change(box(), { target: { value: "what broke?" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("what broke?", [
      expect.objectContaining({ name: "shot.png", type: "image/png" }),
    ]);
    await waitFor(() =>
      expect(
        screen.queryByRole("list", { name: "Images to send" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("sends images alone, with no words", () => {
    const { onSubmit } = setup();
    paste([png("a.png")]);
    expect(
      screen.getByRole("button", { name: "Send to Claude Code" }),
    ).toBeEnabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("", [
      expect.objectContaining({ name: "a.png" }),
    ]);
  });

  it("removes a thumbnail", async () => {
    setup();
    paste([png("a.png"), png("b.png")]);
    fireEvent.click(screen.getByRole("button", { name: "Remove a.png" }));
    await waitFor(() =>
      expect(screen.queryByRole("img", { name: "a.png" })).toBeNull(),
    );
    expect(thumb("b.png")).toBeVisible();
  });

  it("says what it left out: too many, or not an image", () => {
    setup();
    paste(Array.from({ length: 6 }, (_, index) => png(`${index}.png`)));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "A message carries 5 images at most.",
    );
    expect(
      screen.getByRole("button", { name: "Attach images" }),
    ).toBeDisabled();
  });

  it("leaves a paste of plain words alone", () => {
    setup();
    fireEvent.paste(box(), {
      clipboardData: { files: [], items: [], types: ["text/plain"] },
    });
    expect(
      screen.queryByRole("list", { name: "Images to send" }),
    ).not.toBeInTheDocument();
  });

  it("takes images dropped anywhere on the page", () => {
    setup();
    const files = [png("dropped.png")];
    act(() => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.assign(event, {
        dataTransfer: { files, items: [], types: ["Files"] },
      });
      window.dispatchEvent(event);
    });
    expect(thumb("dropped.png")).toBeVisible();
  });

  it("says how an agent without image files gets them", () => {
    setup({ imageNote: "Cursor takes no image files." });
    expect(screen.queryByText("Cursor takes no image files.")).toBeNull();
    paste([png("a.png")]);
    expect(screen.getByText("Cursor takes no image files.")).toBeVisible();
  });
});

describe("linkedAgent", () => {
  const catalog = [
    {
      vendor: "codex",
      name: "Codex",
      installed: true,
      version: null,
      models: [],
      defaultModel: null,
    },
    {
      vendor: "gemini",
      name: "Gemini CLI",
      installed: false,
      version: null,
      models: [],
      defaultModel: null,
    },
  ];

  it("picks a writable agent that is installed", () => {
    expect(linkedAgent("codex", catalog)).toBe("codex");
  });

  it("ignores one that is not installed, unknown values and no value", () => {
    expect(linkedAgent("gemini", catalog)).toBeNull();
    expect(linkedAgent("evil<script>", catalog)).toBeNull();
    expect(linkedAgent("claude", [])).toBeNull();
    expect(linkedAgent(null, catalog)).toBeNull();
  });
});
