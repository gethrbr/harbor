import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatBubble } from "./chat-parts";
import { forgetReadImages, unshownReason } from "./message-images";
import type { ThreadImage, ThreadImageReply } from "./model";

const PNG_URL = "data:image/png;base64,iVBORw0KGgo=";

const image = (fields: Partial<ThreadImage> = {}): ThreadImage => ({
  ref: "a".repeat(32),
  threadId: "s1",
  mediaType: "image/png",
  bytes: 2048,
  width: 800,
  height: 600,
  ...fields,
});

/** An IntersectionObserver that says each element is in view as soon as it is watched. */
class InView {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element): void {
    this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
  unobserve(): void {}
  disconnect(): void {}
}

/** An IntersectionObserver that never says anything is in view. */
class NeverInView {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function bridge(
  answer: (request: {
    threadId: string;
    ref: string;
  }) => Promise<ThreadImageReply>,
): ReturnType<typeof vi.fn> {
  const threadImage = vi.fn(answer);
  window.harbor = { threadImage } as unknown as typeof window.harbor;
  return threadImage;
}

beforeEach(() => {
  forgetReadImages();
  vi.stubGlobal("IntersectionObserver", InView);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.harbor;
});

describe("the images in a message", () => {
  it("shows the image over the words, without its [Image #1] mark", async () => {
    const threadImage = bridge(async () => ({ ok: true, dataUrl: PNG_URL }));
    render(
      <ChatBubble
        text="[Image #1] why is this red"
        at={null}
        images={[image()]}
      />,
    );
    const shown = await screen.findByRole("img", { name: "Image" });
    expect(shown).toHaveAttribute("src", PNG_URL);
    expect(shown).toHaveAttribute("loading", "lazy");
    expect(screen.getByText("why is this red")).toBeInTheDocument();
    expect(screen.queryByText(/\[Image #1\]/)).toBeNull();
    expect(threadImage).toHaveBeenCalledWith({
      threadId: "s1",
      ref: "a".repeat(32),
    });
  });

  it("holds a quiet tile of the image's own shape until it comes into view", () => {
    vi.stubGlobal("IntersectionObserver", NeverInView);
    const threadImage = bridge(async () => ({ ok: true, dataUrl: PNG_URL }));
    const { container } = render(
      <ChatBubble text="look" at={null} images={[image()]} />,
    );
    const tile = container.querySelector<HTMLElement>("[data-image-ref]");
    // 800 x 600 at 240px tall.
    expect(tile?.style.width).toBe("320px");
    expect(tile?.style.aspectRatio).toBe("320 / 240");
    expect(tile).toHaveClass("rounded-md", "border-border");
    expect(
      screen.getByRole("img", { name: "Image, loading" }),
    ).toBeInTheDocument();
    expect(threadImage).not.toHaveBeenCalled();
  });

  it("opens the image large on a click, and Escape closes it", async () => {
    bridge(async () => ({ ok: true, dataUrl: PNG_URL }));
    render(<ChatBubble text="look" at={null} images={[image()]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Image" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("img")).toHaveAttribute("src", PNG_URL);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("puts several images in a row, each 120px tall, and a message of images alone has no empty bubble", async () => {
    bridge(async () => ({ ok: true, dataUrl: PNG_URL }));
    const { container } = render(
      <ChatBubble
        text="[Image #1] [Image #2]"
        at={null}
        images={[
          image(),
          image({ ref: "b".repeat(32), width: 100, height: 100 }),
        ]}
      />,
    );
    expect(
      await screen.findByRole("img", { name: "Image 1" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("img", { name: "Image 2" }),
    ).toBeInTheDocument();
    const tiles = [
      ...container.querySelectorAll<HTMLElement>("[data-image-ref]"),
    ];
    expect(tiles.map((tile) => tile.style.width)).toEqual(["160px", "100px"]);
    expect(container.querySelector(".bg-neutral-300")).toBeNull();
  });

  it("falls back to the Image chip saying why when the image cannot be read", async () => {
    bridge(async () => ({
      ok: false,
      error: "The image is over 10 MB, too big to show.",
    }));
    render(<ChatBubble text="look" at={null} images={[image()]} />);
    expect(
      await screen.findByLabelText(
        "Image: The image is over 10 MB, too big to show.",
      ),
    ).toHaveTextContent("Image");
  });

  it("never asks for an image it knows it cannot show", () => {
    const threadImage = bridge(async () => ({ ok: true, dataUrl: PNG_URL }));
    render(
      <ChatBubble
        text="look"
        at={null}
        images={[
          image({ bytes: null }),
          image({ ref: "c".repeat(32), mediaType: "image/svg+xml" }),
        ]}
      />,
    );
    expect(
      screen.getByLabelText(
        "Image: The image file is no longer on this computer.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(
        "Image: Harbor shows PNG, JPEG, GIF and WebP images only.",
      ),
    ).toBeInTheDocument();
    expect(threadImage).not.toHaveBeenCalled();
  });

  it("says to restart in an app from before images showed", async () => {
    window.harbor = {} as unknown as typeof window.harbor;
    render(<ChatBubble text="look" at={null} images={[image()]} />);
    expect(
      await screen.findByLabelText(/Restart Harbor to see images/),
    ).toBeInTheDocument();
  });

  it("says why an image cannot be shown before asking", () => {
    expect(unshownReason(image())).toBeNull();
    expect(unshownReason(image({ bytes: 11 * 1024 * 1024 }))).toMatch(
      /over 10 MB/,
    );
  });
});
