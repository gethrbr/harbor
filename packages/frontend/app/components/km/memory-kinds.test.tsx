// Claude memory notes by kind: the Notes filter with its counts, the URL
// that keeps the kind, and the panel's lines for a note.
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { KnowledgeItem } from "@/lib/api/knowledge-contract";

import {
  inMemoryKind,
  MemoryKindDetail,
  MemoryKindFilter,
  memoryKindCounts,
  memoryKindFrom,
  MEMORY_TAB_HINT,
  MemoryKindTabs,
  memoryKindWord,
  memoryTabs,
  withMemoryKind,
} from "./memory-kinds";
import { pageTabClass } from "./page-frame";

type Kinded = Pick<KnowledgeItem, "memoryType" | "indexed">;

const ITEMS: Kinded[] = [
  { memoryType: "feedback", indexed: true },
  { memoryType: "feedback", indexed: false },
  { memoryType: "project", indexed: true },
  { memoryType: "reference", indexed: true },
  {},
];

/** Radix opens a DropdownMenu on pointerdown, not click. */
function openMenu(name: RegExp): void {
  fireEvent.pointerDown(screen.getByRole("button", { name }), {
    button: 0,
    ctrlKey: false,
  });
}

describe("the Notes filter", () => {
  it("counts each kind and leaves items without one out", () => {
    expect(memoryKindCounts(ITEMS)).toEqual({
      feedback: 2,
      project: 1,
      reference: 1,
      user: 0,
    });
  });

  it("lists only the kinds there are, corrections first, and picks one", () => {
    const onChange = vi.fn();
    render(<MemoryKindFilter items={ITEMS} value={null} onChange={onChange} />);
    openMenu(/Memory/);
    const options = screen.getAllByRole("menuitem").map((o) => o.textContent);
    expect(options).toEqual([
      "Corrections2",
      "Project memories1",
      "References1",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Project memories/ }));
    expect(onChange).toHaveBeenCalledWith("project");
  });

  it("shows the picked kind and its count on the chip, and offers to clear it", () => {
    const onChange = vi.fn();
    render(
      <MemoryKindFilter items={ITEMS} value="feedback" onChange={onChange} />,
    );
    const chip = screen.getByRole("button", { name: /Corrections 2/ });
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    openMenu(/Corrections/);
    fireEvent.click(screen.getByRole("menuitem", { name: "Any memory" }));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("is not there when no item has a kind", () => {
    const { container } = render(
      <MemoryKindFilter items={[{}, {}]} value={null} onChange={() => {}} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("filters to the kind, and lets everything through with none picked", () => {
    expect(ITEMS.filter((i) => inMemoryKind(i, "feedback"))).toHaveLength(2);
    expect(ITEMS.filter((i) => inMemoryKind(i, null))).toHaveLength(5);
  });
});

describe("the kind in the URL", () => {
  it("reads ?note=, ignores an unknown kind, and keeps the other params", () => {
    expect(memoryKindFrom(new URLSearchParams("note=project"))).toBe("project");
    expect(memoryKindFrom(new URLSearchParams("note=idea"))).toBeNull();
    const params = new URLSearchParams("repo=shop-web");
    expect(withMemoryKind(params, "user").toString()).toBe(
      "repo=shop-web&note=user",
    );
    expect(
      withMemoryKind(new URLSearchParams("repo=a&note=user"), null).toString(),
    ).toBe("repo=a");
  });
});

describe("a note's kind on its row and in its panel", () => {
  it("names one note's kind, and nothing for another item", () => {
    expect(memoryKindWord({ memoryType: "feedback" })).toBe("Correction");
    expect(memoryKindWord({})).toBeNull();
  });

  it("says what the kind means, and when Claude never sees the note listed", () => {
    render(
      <MemoryKindDetail item={{ memoryType: "project", indexed: false }} />,
    );
    screen.getByText("Where some work stood. It goes out of date in weeks.");
    screen.getByText(
      "MEMORY.md does not link to this memory, so Claude never sees it listed.",
    );
  });

  it("is not there for an item that is not a memory note, or a listed note with no kind", () => {
    const { container } = render(<MemoryKindDetail item={{}} />);
    expect(container.innerHTML).toBe("");
    const listed = render(<MemoryKindDetail item={{ indexed: true }} />);
    expect(listed.container.innerHTML).toBe("");
  });
});

describe("Memory's kind tabs", () => {
  it("gives every tab a plain line on what that kind of note is", () => {
    for (const tab of memoryTabs(ITEMS, null)) {
      expect(MEMORY_TAB_HINT[tab.kind ?? "all"]).toMatch(/^[A-Z].+\.$/);
    }
    expect(MEMORY_TAB_HINT.reference).toBe(
      "Where to find something: a link, a file, a dashboard.",
    );
  });

  it("add up to the whole list: notes with no kind are No kind", () => {
    const tabs = memoryTabs(ITEMS, null);
    expect(tabs.map((t) => `${t.label} ${t.count}`)).toEqual([
      "All 5",
      "Corrections 2",
      "Project memories 1",
      "References 1",
      "No kind 1",
    ]);
    expect(tabs.slice(1).reduce((n, t) => n + t.count, 0)).toBe(5);
  });

  it("picks No kind, and keeps it in the address", () => {
    const onChange = vi.fn();
    const { container } = render(
      <MemoryKindTabs items={ITEMS} value={null} onChange={onChange} />,
    );
    // The tabs draw no row of their own: the page's tab row (`PageTabRow`)
    // is the nav, and these are its buttons.
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(container.firstElementChild).toHaveClass("contents");
    const all = screen.getByRole("button", { name: /^All\s*5$/ });
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(all).toHaveClass(...pageTabClass(true).split(" "));
    const noKind = screen.getByRole("button", { name: /^No kind\s*1$/ });
    expect(noKind).toHaveAttribute("aria-pressed", "false");
    expect(noKind).toHaveClass(...pageTabClass(false).split(" "));
    fireEvent.click(noKind);
    expect(onChange).toHaveBeenCalledWith("other");
    expect(memoryKindFrom(new URLSearchParams("note=other"))).toBe("other");
    expect(ITEMS.filter((i) => inMemoryKind(i, "other"))).toEqual([{}]);
    expect(withMemoryKind(new URLSearchParams(), "other").toString()).toBe(
      "note=other",
    );
  });
});
