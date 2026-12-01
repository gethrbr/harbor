import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UserAvatar } from "./user-avatar";

// The store supplies the current user only so `useInitialsAvatar` can be
// consulted; nothing here exercises that preference.
vi.mock("@/stores/user", () => ({
  useUserStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { email: "someone-else@example.com", preferences: {} } }),
}));

function stubImageLoading(outcome: "load" | "error"): void {
  class StubImage {
    private listeners: Record<string, Array<() => void>> = {};
    addEventListener(type: string, handler: () => void): void {
      (this.listeners[type] ||= []).push(handler);
    }
    removeEventListener(): void {}
    set src(_value: string) {
      queueMicrotask(() => {
        for (const handler of this.listeners[outcome] ?? []) handler();
      });
    }
  }
  vi.stubGlobal("Image", StubImage);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const USER = {
  name: "Dana Levi",
  email: "dana@example.com",
  avatar: "https://example.com/avatar.jpg",
};

const shimmer = (container: HTMLElement) =>
  container.querySelector(".animate-pulse");

describe("UserAvatar", () => {
  it("shows a shimmer: not initials: while the photo is loading", () => {
    const { container } = render(<UserAvatar user={USER} />);

    expect(shimmer(container)).not.toBeNull();
    expect(screen.queryByText("DL")).toBeNull();
  });

  it("falls back to initials when the photo fails to load", async () => {
    // An expired or 403 presigned URL. Here initials ARE the right answer:
    // nothing is still coming, so a shimmer would spin forever.
    stubImageLoading("error");
    const { container } = render(<UserAvatar user={USER} />);

    expect(await screen.findByText("DL")).toBeTruthy();
    expect(shimmer(container)).toBeNull();
  });

  it("shows the photo, and no shimmer, once it loads", async () => {
    stubImageLoading("load");
    const { container } = render(<UserAvatar user={USER} />);

    const img = await screen.findByRole("img");
    expect(img.getAttribute("src")).toBe(USER.avatar);
    expect(shimmer(container)).toBeNull();
    expect(screen.queryByText("DL")).toBeNull();
  });

  it("shows initials immediately when the user has no photo", () => {
    const { container } = render(
      <UserAvatar user={{ ...USER, avatar: null }} />,
    );

    expect(screen.getByText("DL")).toBeTruthy();
    expect(shimmer(container)).toBeNull();
  });

  it("returns to a shimmer when the photo changes to a new one", async () => {
    stubImageLoading("load");
    const { container, rerender } = render(<UserAvatar user={USER} />);
    await screen.findByRole("img");

    vi.unstubAllGlobals();
    rerender(
      <UserAvatar user={{ ...USER, avatar: "https://example.com/new.jpg" }} />,
    );

    expect(shimmer(container)).not.toBeNull();
    expect(screen.queryByText("DL")).toBeNull();
  });
});
