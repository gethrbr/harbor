import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatToolLine } from "./chat-parts";
import { DeleteThreadDialog, deleteWords } from "./delete-thread";
import { DiffView } from "./diff-view";
import { editablePath, OpenInEditorButton } from "./open-in-editor";

function withQueries(node: React.ReactElement): React.ReactElement {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

function installBridge(): ReturnType<typeof vi.fn> {
  const openInEditor = vi.fn(async () => ({ ok: true, editor: "Cursor" }));
  window.harbor = {
    openInEditor,
    editors: async () => ({ found: ["Cursor", "TextEdit"], chosen: "Cursor" }),
  } as unknown as typeof window.harbor;
  return openInEditor;
}

afterEach(() => {
  delete window.harbor;
});

describe("editablePath", () => {
  it("takes a whole path and nothing else", () => {
    expect(editablePath("/Users/me/app/src/a.ts")).toBe(
      "/Users/me/app/src/a.ts",
    );
    expect(editablePath(" C:\\code\\a.ts ")).toBe("C:\\code\\a.ts");
    expect(editablePath("src/a.ts")).toBeNull();
    expect(editablePath("npm test")).toBeNull();
    expect(editablePath("")).toBeNull();
  });
});

describe("OpenInEditorButton", () => {
  it("is not drawn in a browser", () => {
    const { container } = render(<OpenInEditorButton path="/tmp/a.ts" />);
    expect(container.innerHTML).toBe("");
  });

  it("names the editor and opens the file through the app", async () => {
    const open = installBridge();
    render(withQueries(<OpenInEditorButton path="/tmp/a.ts" />));
    const button = await screen.findByRole("button", {
      name: "Open in Cursor: /tmp/a.ts",
    });
    expect(button.getAttribute("title")).toBe("Open in Cursor");
    fireEvent.click(button);
    expect(open).toHaveBeenCalledWith("/tmp/a.ts");
  });
});

describe("Open in editor in the chat and the diff", () => {
  it("shows on a file the agent read or edited, not on a command", async () => {
    installBridge();
    const { rerender } = render(
      withQueries(<ChatToolLine name="Read" detail="/tmp/repo/a.ts" />),
    );
    expect(
      await screen.findByRole("button", {
        name: /Open in .*: \/tmp\/repo\/a\.ts/,
      }),
    ).toBeTruthy();
    rerender(withQueries(<ChatToolLine name="Bash" detail="/tmp/run.sh" />));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Open in/ })).toBeNull(),
    );
  });

  it("puts Open in editor over a diff given the file's path", async () => {
    const open = installBridge();
    render(
      withQueries(
        <DiffView
          patch={"@@ -1 +1 @@\n-a\n+b\n"}
          cut={false}
          openPath="/tmp/repo/a.ts"
        />,
      ),
    );
    const button = await screen.findByRole("button", {
      name: "Open in Cursor",
    });
    fireEvent.click(button);
    expect(open).toHaveBeenCalledWith("/tmp/repo/a.ts");
  });
});

describe("DeleteThreadDialog", () => {
  it("says the agent's files stay, and deletes only on the button", () => {
    const onDelete = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <DeleteThreadDialog
        title="Fix the login"
        agent="Claude Code"
        open
        onOpenChange={onOpenChange}
        onDelete={onDelete}
      />,
    );
    expect(screen.getByText(deleteWords("Claude Code"))).toBeTruthy();
    expect(deleteWords("Codex")).toMatch(/own chat files are not deleted/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete from Harbor" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });
});
