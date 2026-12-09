import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  KnowledgeDropTarget,
  KnowledgeSource,
} from "@/lib/api/knowledge-sources";

import { AddKnowledgeDialog } from "./add-knowledge-dialog";

const createMutate = vi.hoisted(() => vi.fn());
const updateMutate = vi.hoisted(() => vi.fn());
const uploadMutate = vi.hoisted(() => vi.fn());
const siteMutate = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars?.target
        ? `${key.split(".").pop()}:${vars.target}`
        : (key.split(".").pop() ?? key),
  }),
}));

vi.mock("@/lib/api/knowledge-sources", () => ({
  useCreateKnowledgeSource: () => ({
    mutate: createMutate,
    isPending: false,
  }),
  useUpdateKnowledgeSource: () => ({
    mutate: updateMutate,
    isPending: false,
  }),
  useUploadKnowledgeSource: () => ({
    mutate: uploadMutate,
    isPending: false,
  }),
  useCreateKnowledgeSite: () => ({
    mutate: siteMutate,
    isPending: false,
  }),
}));

const TARGET: KnowledgeDropTarget = {
  spaceId: "p1",
} as KnowledgeDropTarget;

const source = (over: Partial<KnowledgeSource> = {}): KnowledgeSource =>
  ({
    id: "src1",
    name: "Engineering Handbook",
    sourceType: "FILE",
    content: "the existing body",
    url: null,
    tags: ["eng", "handbook"],
    ...over,
  }) as KnowledgeSource;

function renderDialog(
  props: Partial<Parameters<typeof AddKnowledgeDialog>[0]> = {},
) {
  const onOpenChange = vi.fn();
  const view = render(
    <AddKnowledgeDialog
      open
      onOpenChange={onOpenChange}
      target={TARGET}
      targetLabel="Platform"
      {...props}
    />,
  );
  return { ...view, onOpenChange };
}

const nameInput = () => screen.getByLabelText(/name/i) as HTMLInputElement;

const submitButton = () =>
  screen
    .getAllByRole("button")
    .find((b) =>
      /andExtract|save/i.test(b.textContent ?? ""),
    ) as HTMLButtonElement;

/**
 * A submit that cannot be pressed. When it says why (`disabledReason`) it is
 * `aria-disabled` and still focusable, so `.disabled` alone reads it as live.
 */
const isBlocked = (button: HTMLButtonElement) =>
  button.disabled || button.getAttribute("aria-disabled") === "true";

/** A refusal toast: the product's title, and the reason under it. */
const refused = (title: string, reason: string) =>
  expect(toast.error).toHaveBeenCalledWith(
    title,
    expect.objectContaining({ description: reason }),
  );

beforeEach(() => {
  createMutate.mockReset();
  updateMutate.mockReset();
  uploadMutate.mockReset();
  siteMutate.mockReset();
  vi.mocked(toast.error).mockReset();
});

// ════════════════════════════════════════════════════════════════════════════
//  The state the dialog carries between openings
// ════════════════════════════════════════════════════════════════════════════

describe("re-opening: the dialog must not remember the last submission", () => {
  it("clears a name typed before the previous close", () => {
    const { rerender, onOpenChange } = renderDialog();

    fireEvent.change(nameInput(), { target: { value: "First document" } });
    expect(nameInput().value).toBe("First document");

    // Closed the way the app closes it: the parent flips the prop.
    rerender(
      <AddKnowledgeDialog
        open={false}
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
      />,
    );
    rerender(
      <AddKnowledgeDialog
        open
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
      />,
    );

    expect(nameInput().value).toBe("");
  });

  it("seeds the fields from the source it was opened on", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <AddKnowledgeDialog
        open={false}
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={source()}
      />,
    );

    rerender(
      <AddKnowledgeDialog
        open
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={source()}
      />,
    );

    expect(nameInput().value).toBe("Engineering Handbook");
    expect(screen.getByDisplayValue("the existing body")).toBeTruthy();
    expect(screen.getByDisplayValue("eng, handbook")).toBeTruthy();
  });

  it("opens a URL source on the link tab", () => {
    const onOpenChange = vi.fn();
    const withUrl = source({
      sourceType: "URL",
      url: "https://example.com/handbook",
      content: null,
    });
    const { rerender } = render(
      <AddKnowledgeDialog
        open={false}
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={withUrl}
      />,
    );
    rerender(
      <AddKnowledgeDialog
        open
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={withUrl}
      />,
    );

    expect(
      screen.getByDisplayValue("https://example.com/handbook"),
    ).toBeTruthy();
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  What it refuses to submit
// ════════════════════════════════════════════════════════════════════════════

describe("validation: the name floor is 5 characters", () => {
  it.each([
    ["", false],
    ["abcd", false],
    ["abcde", true],
  ])("name %j → submittable: %s", (value, expected) => {
    renderDialog({ initialMode: "paste" });

    fireEvent.change(nameInput(), { target: { value } });
    fireEvent.change(screen.getByPlaceholderText(/paste|content/i), {
      target: { value: "some body" },
    });

    expect(!isBlocked(submitButton())).toBe(expected);
  });

  it("refuses a paste with a name but no body", () => {
    renderDialog({ initialMode: "paste" });

    fireEvent.change(nameInput(), {
      target: { value: "Engineering Handbook" },
    });

    expect(isBlocked(submitButton())).toBe(true);
  });

  // Whitespace is not content. Trimming at the boundary is what stops a
  // document whose entire body is a newline from reaching extraction.
  it("treats a whitespace-only body as empty", () => {
    renderDialog({ initialMode: "paste" });

    fireEvent.change(nameInput(), {
      target: { value: "Engineering Handbook" },
    });
    fireEvent.change(screen.getByPlaceholderText(/paste|content/i), {
      target: { value: "   \n  " },
    });

    expect(isBlocked(submitButton())).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  What it submits
// ════════════════════════════════════════════════════════════════════════════

describe("submission", () => {
  it("sends the drop target with a pasted document", () => {
    renderDialog({ initialMode: "paste" });

    fireEvent.change(nameInput(), {
      target: { value: "Engineering Handbook" },
    });
    fireEvent.change(screen.getByPlaceholderText(/paste|content/i), {
      target: { value: "  the body  " },
    });
    fireEvent.click(submitButton());

    expect(createMutate).toHaveBeenCalledTimes(1);
    expect(createMutate.mock.calls[0][0]).toMatchObject({
      name: "Engineering Handbook",
      sourceType: "FILE",
      content: "the body",
      spaceId: "p1",
    });
  });

  it("splits tags, trimming and dropping the empties", () => {
    renderDialog({ initialMode: "paste" });

    fireEvent.change(nameInput(), {
      target: { value: "Engineering Handbook" },
    });
    fireEvent.change(screen.getByPlaceholderText(/paste|content/i), {
      target: { value: "body" },
    });
    fireEvent.change(screen.getByPlaceholderText(/tag/i), {
      target: { value: " eng ,, handbook , " },
    });
    fireEvent.click(submitButton());

    expect(createMutate.mock.calls[0][0].tags).toEqual(["eng", "handbook"]);
  });

  it("updates rather than creates when opened on a source", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <AddKnowledgeDialog
        open={false}
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={source()}
      />,
    );
    rerender(
      <AddKnowledgeDialog
        open
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={source()}
      />,
    );

    fireEvent.click(submitButton());

    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(createMutate).not.toHaveBeenCalled();
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ sourceId: "src1" });
  });

  it("names the destination in the title, so the drop is never a guess", () => {
    renderDialog();
    expect(screen.getByText(/Platform/)).toBeTruthy();
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  Closing over a draft
// ════════════════════════════════════════════════════════════════════════════

const pressEscape = () =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });

const question = () =>
  screen.queryByRole("alertdialog", { name: "Discard this draft?" });

describe("closing: a pasted CLAUDE.md is not thrown away by Escape", () => {
  it("keeps the dialog open and asks when text was pasted", () => {
    const { onOpenChange } = renderDialog({ initialMode: "paste" });
    fireEvent.change(screen.getByPlaceholderText(/paste|content/i), {
      target: { value: "# CLAUDE.md\n\nUse npm, not pnpm." },
    });

    pressEscape();

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(question()).toBeInTheDocument();
  });

  it("asks from Cancel too, and Discard closes", () => {
    const { onOpenChange } = renderDialog({ initialMode: "paste" });
    fireEvent.change(nameInput(), { target: { value: "Handbook" } });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes an empty dialog straight away", () => {
    const { onOpenChange } = renderDialog();

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(question()).not.toBeInTheDocument();
  });

  // An edit opened and left alone is a reading, not a draft.
  it("closes an untouched edit straight away", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <AddKnowledgeDialog
        open={false}
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={source()}
      />,
    );
    rerender(
      <AddKnowledgeDialog
        open
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={source()}
      />,
    );

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  Refused files
// ════════════════════════════════════════════════════════════════════════════

const MB = 1024 * 1024;

const fileOf = (name: string, size = 10): File => {
  const file = new File(["x"], name);
  Object.defineProperty(file, "size", { value: size });
  return file;
};

const dropzone = () => {
  const zone = screen.getByText("dropzoneTitle").closest("div");
  if (!zone) throw new Error("no dropzone rendered");
  return zone;
};

const drop = (...files: File[]) =>
  fireEvent.drop(dropzone(), {
    dataTransfer: { files, types: ["Files"] },
  });

describe("refused files: a drop is never silent", () => {
  it("says a file is over the 10 MB limit", async () => {
    renderDialog();

    drop(fileOf("notes.pdf", 11 * MB));

    await waitFor(() =>
      refused("Couldn't add that file", "notes.pdf is over 10 MB."),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("says a file is a type Harbor does not read, and which it does", async () => {
    renderDialog();

    drop(fileOf("design.sketch"));

    await waitFor(() =>
      refused(
        "Couldn't add that file",
        "design.sketch isn't a file type Harbor reads. Use .md, .markdown, .mdc, .txt, .csv, .pdf, .docx, .xlsx, .pptx, .html or .htm.",
      ),
    );
  });

  it("takes a file it reads without a word", async () => {
    renderDialog();

    drop(fileOf("handbook.md"));

    await waitFor(() => expect(screen.getByText("handbook.md")).toBeTruthy());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("says one at a time, once, when several land together", async () => {
    renderDialog();

    drop(fileOf("a.md"), fileOf("b.md"));

    await waitFor(() =>
      refused(
        "Couldn't add 2 files",
        "a.md and b.md weren't added. Add one file at a time.",
      ),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("refuses a browsed file the same way", async () => {
    renderDialog();
    const input =
      document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("no file input rendered");

    fireEvent.change(input, {
      target: { files: [fileOf("scan.pdf", 12 * MB)] },
    });

    await waitFor(() =>
      refused("Couldn't add that file", "scan.pdf is over 10 MB."),
    );
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  The floor said, and the upload's progress shown
// ════════════════════════════════════════════════════════════════════════════

describe("the name floor is said, not silent", () => {
  it("shows the rule under the name while it is unmet, and on the submit", () => {
    renderDialog({ initialMode: "paste" });

    fireEvent.change(nameInput(), { target: { value: "abcd" } });

    expect(screen.getByText("At least 5 characters")).toBeTruthy();
    expect(nameInput().getAttribute("aria-describedby")).toBe(
      "source-name-min",
    );
    expect(submitButton().hasAttribute("disabled")).toBe(true);
    expect(
      submitButton().closest("[data-reason]")?.getAttribute("data-reason"),
    ).toBeTruthy();
  });

  it("drops the rule once the name is long enough", () => {
    renderDialog({ initialMode: "paste" });

    fireEvent.change(nameInput(), { target: { value: "abcde" } });

    expect(screen.queryByText("At least 5 characters")).toBeNull();
    expect(nameInput().getAttribute("aria-describedby")).toBeNull();
  });

  // An upload takes its name from the file, so the floor is not in play.
  it("does not show the rule on the upload tab", () => {
    renderDialog();

    expect(screen.queryByText("At least 5 characters")).toBeNull();
  });
});

describe("upload progress", () => {
  const startUpload = async () => {
    renderDialog();
    drop(fileOf("handbook.md"));
    await waitFor(() => expect(screen.getByText("handbook.md")).toBeTruthy());
    fireEvent.click(submitButton());
    expect(uploadMutate).toHaveBeenCalledTimes(1);
    const [input, options] = uploadMutate.mock.calls[0] as [
      { onProgress: (percent: number) => void },
      { onSettled: () => void },
    ];
    return { input, options };
  };

  it("shows how far the file has got while it uploads", async () => {
    const { input } = await startUpload();

    act(() => input.onProgress(40));

    expect(screen.getByText("Uploading, 40%")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(
      "Uploading, 40%",
    );
  });

  it("takes the bar away once the upload settles", async () => {
    const { input, options } = await startUpload();

    act(() => input.onProgress(100));
    expect(screen.getByText("Uploaded, finishing up")).toBeTruthy();

    act(() => options.onSettled());

    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  "Every page under this address"
// ════════════════════════════════════════════════════════════════════════════

describe("reading a whole site", () => {
  const urlInput = () => screen.getByLabelText("url");
  const wholeSiteBox = () =>
    screen.getByRole("checkbox", { name: "wholeSite" });

  it("asks for no name, and sends the address, tags and drop target", () => {
    renderDialog({ initialMode: "link" });

    fireEvent.click(wholeSiteBox());
    fireEvent.change(urlInput(), {
      target: { value: "  https://gethrbr.com/docs  " },
    });
    fireEvent.change(screen.getByPlaceholderText(/tag/i), {
      target: { value: "docs" },
    });

    // No name typed, and the submit is still live: each page is named after
    // its own title.
    expect(isBlocked(submitButton())).toBe(false);
    expect(submitButton().textContent).toMatch(/readSiteAndExtract/);
    fireEvent.click(submitButton());

    expect(createMutate).not.toHaveBeenCalled();
    expect(siteMutate).toHaveBeenCalledTimes(1);
    expect(siteMutate.mock.calls[0][0]).toEqual({
      url: "https://gethrbr.com/docs",
      tags: ["docs"],
      spaceId: "p1",
    });
  });

  it("still adds one page when the box is left unticked", () => {
    renderDialog({ initialMode: "link" });

    fireEvent.change(nameInput(), { target: { value: "Docs page" } });
    fireEvent.change(urlInput(), {
      target: { value: "https://gethrbr.com/docs" },
    });
    fireEvent.click(submitButton());

    expect(siteMutate).not.toHaveBeenCalled();
    expect(createMutate.mock.calls[0][0]).toMatchObject({
      name: "Docs page",
      sourceType: "URL",
      url: "https://gethrbr.com/docs",
    });
  });

  it("is not offered when editing a link that already exists", () => {
    const onOpenChange = vi.fn();
    const withUrl = source({
      sourceType: "URL",
      url: "https://example.com/handbook",
      content: null,
    });
    const { rerender } = render(
      <AddKnowledgeDialog
        open={false}
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={withUrl}
      />,
    );
    rerender(
      <AddKnowledgeDialog
        open
        onOpenChange={onOpenChange}
        target={TARGET}
        targetLabel="Platform"
        source={withUrl}
      />,
    );

    expect(screen.queryByRole("checkbox", { name: "wholeSite" })).toBeNull();
  });
});
