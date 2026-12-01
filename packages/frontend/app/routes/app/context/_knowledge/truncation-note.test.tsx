// The 100k truncation, on the row.
//
// Falsified against its own production change: hardcoding the ceiling in the
// component instead of reading `contentTruncatedAt` passes the first test and
// fails the third, which is exactly the drift the field exists to prevent.
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { KnowledgeRow } from "./knowledge-rows";
import { TruncationNote } from "./truncation-note";

const sourceRow = (
  contentTruncatedAt: number | null,
  contentReadTo: number | null = null,
): KnowledgeRow =>
  ({
    id: "src_1",
    kind: "SOURCE",
    title: "Engineering handbook",
    status: "ACTIVE",
    scopeLevel: "WORKSPACE",
    spaceId: null,
    spaceIds: [],
    spaceNames: [],
    createdAt: "2026-08-10T10:00:00.000Z",
    measurable: false,
    search: "engineering handbook",
    entity: {
      type: "source",
      data: {
        id: "src_1",
        name: "Engineering handbook",
        contentTruncatedAt,
        contentReadTo,
      },
    },
  }) as unknown as KnowledgeRow;

describe("TruncationNote", () => {
  it("says what was stored and what that costs", () => {
    render(<TruncationNote row={sourceRow(100_000)} />);

    expect(screen.getByText(/100,000/)).toBeInTheDocument();
    expect(
      screen.getByText(/Ask and rule extraction never saw the rest/),
    ).toBeInTheDocument();
  });

  it("renders nothing for a whole document", () => {
    const { container } = render(<TruncationNote row={sourceRow(null)} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("prints the server's ceiling, not one of its own", () => {
    render(<TruncationNote row={sourceRow(250_000)} />);

    expect(screen.getByText(/250,000/)).toBeInTheDocument();
  });

  it("renders nothing for a row that is not a document", () => {
    const rule = {
      ...sourceRow(100_000),
      kind: "RULE",
      entity: { type: "convention", data: {} },
    } as unknown as KnowledgeRow;

    const { container } = render(<TruncationNote row={rule} />);

    expect(container).toBeEmptyDOMElement();
  });
});

// Under a read cap, rule extraction reads the first 150,000
// characters. The row says what was read and the way to the rest.
describe("TruncationNote under a read cap", () => {
  it("says what was read of a long file, in pages, and the way out", () => {
    render(<TruncationNote row={sourceRow(null, 150_000)} />);

    expect(screen.getByText(/150,000/)).toBeInTheDocument();
    expect(screen.getByText(/about 36 pages/)).toBeInTheDocument();
    expect(screen.getByText(/Pro reads the whole file/)).toBeInTheDocument();
    expect(screen.queryByText(/are stored/)).not.toBeInTheDocument();
  });

  it("says both when a file was cut at storage and read only to Free's ceiling", () => {
    render(<TruncationNote row={sourceRow(500_000, 150_000)} />);

    // Not "the whole file": the next line says only part of it is stored.
    expect(
      screen.getByText(/Pro reads all of what is stored/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/whole file/)).not.toBeInTheDocument();
    expect(screen.getByText(/500,000/)).toBeInTheDocument();
  });

  it("prints the server's read ceiling, not one of its own", () => {
    render(<TruncationNote row={sourceRow(null, 80_000)} />);

    expect(screen.getByText(/80,000/)).toBeInTheDocument();
    expect(screen.queryByText(/150,000/)).not.toBeInTheDocument();
  });
});
