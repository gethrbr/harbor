import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it } from "vitest";

import {
  listSortFrom,
  nextListSort,
  SortHead,
  sortRows,
  useListSort,
  withListSort,
} from "./list-sort";

const COLS = ["name", "size"] as const;

interface Row {
  name: string;
  size: number | null;
}

const ROWS: Row[] = [
  { name: "beta", size: 2 },
  { name: "Alpha", size: null },
  { name: "gamma", size: 10 },
  { name: "alpha", size: 2 },
];

const KEYS = {
  name: (row: Row) => row.name,
  size: (row: Row) => row.size,
};

describe("listSortFrom", () => {
  it("reads a column and a direction", () => {
    const params = new URLSearchParams("sort=size&dir=desc");
    expect(listSortFrom(params, COLS)).toEqual({ col: "size", dir: "desc" });
  });

  it("is the page's own order for a missing or unknown column", () => {
    expect(listSortFrom(new URLSearchParams(""), COLS).col).toBeNull();
    // Knowledge's date order shares the param: not a column here.
    expect(
      listSortFrom(new URLSearchParams("sort=newest"), COLS).col,
    ).toBeNull();
  });

  it("reads anything but desc as ascending", () => {
    const params = new URLSearchParams("sort=name&dir=sideways");
    expect(listSortFrom(params, COLS).dir).toBe("asc");
  });
});

describe("nextListSort", () => {
  it("steps first order, the other way, then the page's own", () => {
    let sort = listSortFrom(new URLSearchParams(""), COLS);
    sort = nextListSort(sort, "size", "desc");
    expect(sort).toEqual({ col: "size", dir: "desc" });
    sort = nextListSort(sort, "size", "desc");
    expect(sort).toEqual({ col: "size", dir: "asc" });
    sort = nextListSort(sort, "size", "desc");
    expect(sort.col).toBeNull();
  });

  it("starts over on another column", () => {
    const sort = nextListSort({ col: "size", dir: "asc" }, "name", "asc");
    expect(sort).toEqual({ col: "name", dir: "asc" });
  });
});

describe("withListSort", () => {
  it("writes and clears both params, keeping the others", () => {
    const base = new URLSearchParams("item=7");
    const on = withListSort(base, { col: "name", dir: "desc" });
    expect(on.toString()).toBe("item=7&sort=name&dir=desc");
    const off = withListSort(on, { col: null, dir: "asc" });
    expect(off.toString()).toBe("item=7");
  });
});

describe("sortRows", () => {
  it("keeps the page's order with no column", () => {
    expect(sortRows(ROWS, { col: null, dir: "asc" }, KEYS)).toEqual(ROWS);
  });

  it("sorts words case-blind and stable", () => {
    const names = sortRows(ROWS, { col: "name", dir: "asc" }, KEYS).map(
      (row) => row.name,
    );
    // "Alpha" and "alpha" tie: they keep the page's order.
    expect(names).toEqual(["Alpha", "alpha", "beta", "gamma"]);
  });

  it("sorts numbers as numbers, unknown last either way", () => {
    const up = sortRows(ROWS, { col: "size", dir: "asc" }, KEYS);
    expect(up.map((row) => row.size)).toEqual([2, 2, 10, null]);
    const down = sortRows(ROWS, { col: "size", dir: "desc" }, KEYS);
    expect(down.map((row) => row.size)).toEqual([10, 2, 2, null]);
    // Ties keep the page's order going down too.
    expect(down.slice(1, 3).map((row) => row.name)).toEqual(["beta", "alpha"]);
  });

  it("orders numbers inside words naturally", () => {
    const rows = [{ name: "rule 10" }, { name: "rule 9" }];
    const sorted = sortRows(
      rows,
      { col: "name", dir: "asc" },
      {
        name: (row: { name: string }) => row.name,
      },
    );
    expect(sorted.map((row) => row.name)).toEqual(["rule 9", "rule 10"]);
  });

  it("does not change the rows it was given", () => {
    const copy = [...ROWS];
    sortRows(ROWS, { col: "name", dir: "desc" }, KEYS);
    expect(ROWS).toEqual(copy);
  });
});

function Harness(): React.ReactElement {
  const { sort, onSort } = useListSort(COLS);
  const { search } = useLocation();
  return (
    <div role="row">
      <SortHead label="Name" col="name" sort={sort} onSort={onSort} />
      <SortHead
        label="Size"
        col="size"
        sort={sort}
        onSort={onSort}
        first="desc"
      />
      <output>{search}</output>
    </div>
  );
}

describe("SortHead with useListSort", () => {
  it("puts the order in the address and says it to screen readers", () => {
    render(
      <MemoryRouter initialEntries={["/list?item=3"]}>
        <Harness />
      </MemoryRouter>,
    );
    const size = screen.getByRole("button", { name: /size/i });
    const head = (name: string): HTMLElement =>
      screen.getByRole("columnheader", { name: new RegExp(name, "i") });
    expect(head("size")).toHaveAttribute("aria-sort", "none");

    fireEvent.click(size);
    expect(screen.getByRole("status").textContent).toBe(
      "?item=3&sort=size&dir=desc",
    );
    expect(head("size")).toHaveAttribute("aria-sort", "descending");

    fireEvent.click(size);
    expect(head("size")).toHaveAttribute("aria-sort", "ascending");

    fireEvent.click(size);
    expect(screen.getByRole("status").textContent).toBe("?item=3");
    expect(head("size")).toHaveAttribute("aria-sort", "none");
  });

  it("is reached by the keyboard", () => {
    render(
      <MemoryRouter initialEntries={["/list"]}>
        <Harness />
      </MemoryRouter>,
    );
    const name = screen.getByRole("button", { name: /name/i });
    name.focus();
    expect(name).toHaveFocus();
    fireEvent.click(name);
    expect(screen.getByRole("columnheader", { name: /name/i })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
  });
});
