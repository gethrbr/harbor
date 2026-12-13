import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { howToDraftFrom } from "./how-to-draft";
import { howToFieldProblem, SaveHowToSheet } from "./how-to-sheet";
import { ChatAgentMessage, ChatBubble } from "./threads/chat-parts";

const post = vi.fn();
vi.mock("@/lib/api/axios", () => ({
  default: { post: (...args: unknown[]) => post(...args), get: vi.fn() },
}));
vi.mock("@/stores/workspaces", () => ({
  useWorkspaceStore: (
    pick: (s: { activeWorkspace: { id: string } }) => unknown,
  ) => pick({ activeWorkspace: { id: "ws_1" } }),
}));
const success = vi.fn();
vi.mock("sonner", () => ({
  toast: { success: (...args: unknown[]) => success(...args), error: vi.fn() },
}));

function withApp(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const STEPS = "1. Bump the version.\n2. Run npm publish from packages/cli.";

beforeEach(() => {
  post.mockReset();
  success.mockReset();
});

describe("howToDraftFrom", () => {
  it("takes the first line, without its Markdown, as the title and keeps the words as the steps", () => {
    const draft = howToDraftFrom(
      "## **Release** the `cli`\n\n1. Bump it\n2. Publish",
    );
    expect(draft).toEqual({
      title: "Release the cli",
      whenToUse: "",
      body: "## **Release** the `cli`\n\n1. Bump it\n2. Publish",
    });
  });

  it("drops image marks and cuts a long first line at a word", () => {
    const draft = howToDraftFrom(`[Image #1] ${"deploy the app ".repeat(10)}`);
    expect(draft.title.length).toBeLessThanOrEqual(80);
    expect(draft.title.endsWith(" ")).toBe(false);
    expect(draft.body.startsWith("deploy")).toBe(true);
  });
});

describe("howToFieldProblem", () => {
  it("names what a field still needs, by the backend's ceilings", () => {
    expect(howToFieldProblem("title", "ab")).toBe("At least 3 characters.");
    expect(howToFieldProblem("body", "a".repeat(8_001))).toBe(
      "At most 8,000 characters.",
    );
    expect(howToFieldProblem("whenToUse", "When we ship")).toBeNull();
  });
});

describe("Save as how-to in a chat", () => {
  it("offers it on your message and on an agent's reply", () => {
    const onSaveHowTo = vi.fn();
    render(
      <>
        <ChatBubble text="ship it" at={null} onSaveHowTo={onSaveHowTo} />
        <ChatAgentMessage text={STEPS} at={null} onSaveHowTo={onSaveHowTo}>
          <p>{STEPS}</p>
        </ChatAgentMessage>
      </>,
    );
    const buttons = screen.getAllByRole("button", { name: /Save as how-to/ });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(onSaveHowTo).toHaveBeenCalledWith(STEPS);
  });

  it("is not offered where no how-to can be saved", () => {
    render(<ChatBubble text="ship it" at={null} />);
    expect(screen.queryByRole("button", { name: /Save as how-to/ })).toBeNull();
  });
});

describe("SaveHowToSheet", () => {
  it("saves the filled-in steps with the chat's repo, says so and closes", async () => {
    post.mockResolvedValue({
      data: {
        success: true,
        data: {
          id: "howto_1",
          title: "Release the CLI",
          version: 1,
          created: true,
          unchanged: false,
          live: true,
        },
      },
    });
    const onSaved = vi.fn();
    const onClose = vi.fn();
    withApp(
      <SaveHowToSheet
        draft={{ title: "Release the CLI", whenToUse: "", body: STEPS }}
        place={{ originUrl: "git@github.com:acme/app.git" }}
        onSaved={onSaved}
        onClose={onClose}
      />,
    );

    const save = screen.getByRole("button", { name: "Save how-to" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("When to use it"), {
      target: { value: "When a CLI version is ready" },
    });
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith("/workspaces/ws_1/context/how-tos", {
      title: "Release the CLI",
      whenToUse: "When a CLI version is ready",
      body: STEPS,
      originUrl: "git@github.com:acme/app.git",
    });
    expect(success).toHaveBeenCalledWith(
      "How-to saved",
      expect.objectContaining({
        description: "Every agent can open it now.",
        action: expect.objectContaining({ label: "Open" }),
      }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the words and says why when the save is refused", async () => {
    post.mockRejectedValue({
      response: {
        status: 409,
        data: { message: "Give it another title." },
      },
    });
    const onClose = vi.fn();
    withApp(
      <SaveHowToSheet
        draft={{
          title: "Release the CLI",
          whenToUse: "When a CLI version is ready",
          body: STEPS,
        }}
        place={{ spaceId: "space_1" }}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save how-to" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /not saved.*another title/,
    );
    expect(post.mock.calls[0]![1]).toMatchObject({ spaceId: "space_1" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Title")).toHaveValue("Release the CLI");
  });
});
