import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  directionOf,
  NOTE_END,
  NOTE_START,
  appliedRules,
  ReplyMarkdown,
  savedTitle,
  splitHandoffNote,
} from "./reply-markdown";

const NOTE = [
  "Goal: Send X creator offer DMs",
  "",
  "## Files",
  "docs/X_PLAN.md",
  "notes/limits.md",
].join("\n");

describe("splitHandoffNote", () => {
  it("leaves a reply with no note whole", () => {
    expect(splitHandoffNote("just words")).toEqual({
      before: "just words",
      note: null,
      after: "",
    });
  });

  it("cuts the note out from between its markers", () => {
    const pieces = splitHandoffNote(
      `Here it is.\n${NOTE_START}\n${NOTE}\n${NOTE_END}\nSaved.`,
    );
    expect(pieces).toEqual({
      before: "Here it is.",
      note: NOTE,
      after: "Saved.",
    });
  });

  it("runs a note still being written to the end", () => {
    const pieces = splitHandoffNote(`${NOTE_START}\nGoal: half`);
    expect(pieces).toEqual({ before: "", note: "Goal: half", after: "" });
  });
});

describe("ReplyMarkdown", () => {
  it("keeps a single line break as a break", () => {
    const { container } = render(<ReplyMarkdown text={"one\ntwo"} />);
    expect(container.querySelectorAll("br")).toHaveLength(1);
  });

  it("draws GitHub tables and strikethrough", () => {
    const { container } = render(
      <ReplyMarkdown text={"| a | b |\n| - | - |\n| 1 | 2 |\n\n~~gone~~"} />,
    );
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("del")?.textContent).toBe("gone");
  });

  it("shows a handoff note as its own card, without the markers", () => {
    render(
      <ReplyMarkdown
        text={`Here it is.\n${NOTE_START}\n${NOTE}\n${NOTE_END}\nSaved.`}
      />,
    );
    const card = screen.getByRole("region", { name: "Handoff note" });
    expect(card.textContent).toContain("docs/X_PLAN.md");
    expect(card.querySelectorAll("br").length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("===");
    expect(screen.getByText("Saved.")).toBeTruthy();
  });

  it("never draws an image", () => {
    const { container } = render(<ReplyMarkdown text="![x](http://a/b.png)" />);
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("tables in a reply", () => {
  const TABLE = [
    "| Width | Panel | Title share | Cost |",
    "| --- | --- | --- | --- |",
    "| 1280 | open | 41% | $1,204 |",
    "| 1512 | closed | 48% | |",
    "| 1728 | v2 panel | 47% | $12.50 |",
  ].join("\n");

  function columnClass(index: number): string[] {
    return Array.from(document.querySelectorAll("tr")).map(
      (row) => row.children[index]?.className ?? "",
    );
  }

  it("frames the table so a wide one scrolls inside, not the chat", () => {
    const { container } = render(<ReplyMarkdown text={TABLE} />);
    const frame = container.querySelector("[data-reply-table]");
    expect(frame).not.toBeNull();
    expect(frame?.className).toContain("overflow-x-auto");
    expect(frame?.firstElementChild?.tagName).toBe("TABLE");
    expect(frame?.firstElementChild?.className).toContain("tabular-nums");
  });

  it("gives every cell room on both sides and the header a quieter ink", () => {
    render(<ReplyMarkdown text={TABLE} />);
    for (const cell of document.querySelectorAll("th, td")) {
      expect(cell.className).toContain("px-3");
      expect(cell.className).toContain("py-1.5");
    }
    const header = screen.getByRole("columnheader", { name: "Panel" });
    expect(header.className).toContain("text-text-secondary");
    expect(header.className).toContain("text-2xs");
  });

  it("end-aligns a column of numbers, header included, and only those", () => {
    render(<ReplyMarkdown text={TABLE} />);
    // Width: all numbers. Title share: percents. Cost: money, one empty.
    for (const index of [0, 2, 3]) {
      for (const name of columnClass(index)) {
        // The header says `text-end`; a number cell names the side, since
        // it reads left to right in any table.
        expect(name).toMatch(/text-end|text-right/);
      }
    }
    // Panel: words, one with a digit in it.
    for (const name of columnClass(1)) {
      expect(name).toContain("text-start");
      expect(name).not.toMatch(/text-end|text-right/);
    }
  });

  it("keeps the alignment the writer asked for", () => {
    render(<ReplyMarkdown text={"| n |\n| :-- |\n| 4 |\n| 5 |"} />);
    for (const name of columnClass(0)) expect(name).not.toContain("text-end");
  });
});

describe("columns that keep their shape", () => {
  it("keeps short values whole and lets long text wrap no narrower than a phrase", () => {
    render(
      <ReplyMarkdown
        text={[
          "| Date | Post |",
          "| --- | --- |",
          '| 12-06 | "We asked Claude 144 buyer questions" + dev.to card |',
        ].join("\n")}
      />,
    );
    const [date, post] = Array.from(document.querySelectorAll("tbody td")).map(
      (cell) => cell.className,
    );
    expect(date).toContain("whitespace-nowrap");
    expect(post).toContain("min-w-[10rem]");
    expect(post).not.toContain("whitespace-nowrap");
  });
});

describe("each block takes its own direction", () => {
  const MIXED = [
    "אני בודק את הטבלה עכשיו.",
    "",
    "Then the English part.",
    "",
    "- פריט ראשון",
    "- second item",
    "",
    "> ציטוט",
    "",
    "## כותרת",
    "",
    "Run `npm test` here.",
    "",
    "```",
    "const a = 1;",
    "```",
    "",
    "| שם | n |",
    "| --- | --- |",
    "| א | 1 |",
  ].join("\n");

  it("puts dir=auto on every paragraph, item and heading, not on the whole reply", () => {
    const { container } = render(<ReplyMarkdown text={MIXED} />);
    expect(container.firstElementChild?.hasAttribute("dir")).toBe(false);
    for (const tag of ["p", "li", "h2"]) {
      const found = container.querySelectorAll(tag);
      expect(found.length, tag).toBeGreaterThan(0);
      for (const element of found)
        expect(element.getAttribute("dir"), tag).toBe("auto");
    }
  });

  it("reads a list's, a quote's and a table's direction from their words", () => {
    const { container } = render(<ReplyMarkdown text={MIXED} />);
    // dir="auto" would skip the items, which carry their own dir.
    expect(container.querySelector("ul")?.getAttribute("dir")).toBe("rtl");
    expect(container.querySelector("blockquote")?.getAttribute("dir")).toBe(
      "rtl",
    );
    expect(container.querySelector("table")?.getAttribute("dir")).toBe("rtl");
    // Cells follow their table, so a column lines up on one side.
    expect(container.querySelector("td")?.hasAttribute("dir")).toBe(false);
  });

  it("keeps code left to right, inline and in blocks", () => {
    const { container } = render(<ReplyMarkdown text={MIXED} />);
    expect(container.querySelector("pre")?.getAttribute("dir")).toBe("ltr");
    for (const code of container.querySelectorAll("code")) {
      expect(code.getAttribute("dir")).toBe("ltr");
    }
  });

  it("gives a table's frame the table's direction", () => {
    const { container } = render(<ReplyMarkdown text={MIXED} />);
    expect(
      container.querySelector("[data-reply-table]")?.getAttribute("dir"),
    ).toBe("rtl");
  });
});

describe("directionOf", () => {
  it("goes by the first letter, past digits, marks and code", () => {
    expect(directionOf("3 גלובליים")).toBe("rtl");
    expect(directionOf("~/.config ok")).toBe("ltr");
    expect(directionOf("Claude Code מכניס")).toBe("ltr");
    expect(directionOf("مرحبا")).toBe("rtl");
    expect(directionOf("42 %")).toBe("ltr");
  });
});

describe("numbers in a right-to-left table", () => {
  it("read left to right and sit on the table's end side", () => {
    render(
      <ReplyMarkdown
        text={"| איפה | טוקנים |\n| --- | --- |\n| gtm | ~138M |"}
      />,
    );
    const [name, tokens] = Array.from(document.querySelectorAll("td"));
    expect(tokens.getAttribute("dir")).toBe("ltr");
    expect(tokens.className).toContain("text-left");
    expect(name.hasAttribute("dir")).toBe(false);
    expect(document.querySelectorAll("th")[1].className).toContain("text-end");
  });
});

describe("the capture pass's saved line", () => {
  it("reads the title out of the line the pass asks for", () => {
    expect(savedTitle('Harbor: saved "Locale filter ships zero pages".')).toBe(
      "Locale filter ships zero pages",
    );
    expect(savedTitle("Harbor: saved \u201cCurly quotes\u201d")).toBe(
      "Curly quotes",
    );
  });

  it("leaves any other sentence alone", () => {
    expect(savedTitle("Harbor saved nothing here.")).toBeNull();
    expect(savedTitle('I think Harbor: saved "x" is a phrase')).toBeNull();
  });

  it("shows the line as Harbor's card, with the paragraphs around it as they were", () => {
    render(
      <ReplyMarkdown
        text={'Merged it.\n\nHarbor: saved "Locale filter ships zero pages".'}
      />,
    );
    expect(screen.getByText("Saved to Harbor")).toBeInTheDocument();
    expect(
      screen.getByText("Locale filter ships zero pages"),
    ).toBeInTheDocument();
    expect(screen.getByText("Merged it.").tagName).toBe("P");
    expect(screen.queryByText(/Harbor: saved/)).toBeNull();
  });
});

describe("code blocks", () => {
  it("have a Copy button that copies the block's words", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<ReplyMarkdown text={"Post:\n\n```\nline one\nline two\n```"} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("line one\nline two");
    expect(
      await screen.findByRole("button", { name: "Copied" }),
    ).toBeInTheDocument();
  });

  it("wrap words with no language, and keep code with one on its lines", () => {
    const { container } = render(
      <ReplyMarkdown text={"```\nwords\n```\n\n```ts\nconst a = 1;\n```"} />,
    );
    const [plain, code] = [...container.querySelectorAll("pre")];
    expect(plain.className).toMatch(/whitespace-pre-wrap/);
    expect(code.className).not.toMatch(/whitespace-pre-wrap/);
  });
});

describe("the harbor-applied sign-off", () => {
  it("reads the rule numbers, and nothing else", () => {
    expect(appliedRules("harbor-applied: #3")).toEqual([3]);
    expect(appliedRules("harbor-applied: #3, #7")).toEqual([3, 7]);
    expect(appliedRules("we use harbor-applied: #3 lines")).toBeNull();
  });

  it("shows as Harbor's mark, not a raw line", () => {
    render(<ReplyMarkdown text={"Done.\n\nharbor-applied: #3"} />);
    expect(screen.getByText("Used a rule from Harbor")).toBeInTheDocument();
    expect(screen.queryByText(/harbor-applied/)).toBeNull();
  });
});
