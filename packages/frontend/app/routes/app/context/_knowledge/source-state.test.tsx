// what a source row says.

import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeTreeSource } from "@/lib/api/knowledge-tree";

import { buildKnowledgeRows } from "./knowledge-rows";
import { SourceState } from "./source-state";

const NOW = new Date("2026-10-16T12:00:00.000Z");

const source = (
  overrides: Partial<KnowledgeTreeSource> = {},
): KnowledgeTreeSource => ({
  id: "src_1",
  name: "Payments docs",
  sourceType: "URL",
  status: "ACTIVE",
  url: "https://acme.dev/payments",
  fileName: null,
  fileSizeBytes: null,
  tags: [],
  lastExtractedAt: "2026-10-14T12:00:00.000Z",
  extractionError: null,
  scopeLevel: "WORKSPACE",
  spaceId: null,
  createdById: "usr_1",
  createdAt: "2026-10-01T09:00:00.000Z",
  conventionCount: 4,
  contentTruncatedAt: null,
  contentReadTo: null,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SourceState", () => {
  it("says how many rules came from a source and when it was last read", () => {
    render(
      <SourceState
        source={source({ lastReadAt: "2026-10-16T09:00:00.000Z" })}
        busy={false}
      />,
    );

    expect(screen.getByText("4 rules · read 3h ago")).toBeInTheDocument();
  });

  it("falls back to the last extraction for a file, which is never fetched", () => {
    render(
      <SourceState
        source={source({ sourceType: "FILE", url: null, lastReadAt: null })}
        busy={false}
      />,
    );

    expect(screen.getByText("4 rules · read 2d ago")).toBeInTheDocument();
  });

  it("says a site page is read again every day", () => {
    render(
      <SourceState
        source={source({
          conventionCount: 1,
          siteUrl: "https://acme.dev/docs",
        })}
        busy={false}
      />,
    );

    expect(screen.getByText("1 rule · read 2d ago")).toHaveAttribute(
      "title",
      "Harbor reads this page again every day, with every page under https://acme.dev/docs",
    );
  });

  it("says Couldn't read, with the reason, and keeps the rules an earlier read made", () => {
    render(
      <SourceState
        source={source({
          status: "ERROR",
          extractionError: "https://acme.dev/payments answered 404",
        })}
        busy={false}
      />,
    );

    const badge = screen.getByText("Couldn't read");
    expect(badge).toHaveAttribute(
      "title",
      "https://acme.dev/payments answered 404",
    );
    // The reason is read out too, not only shown on hover.
    expect(badge).toHaveTextContent("answered 404");
    expect(screen.getByText("4 rules")).toBeInTheDocument();
  });

  it("says Reading… until the first extraction lands, and not beside a Re-sync spinner", () => {
    const reading = source({ lastExtractedAt: null, conventionCount: 0 });

    const { rerender } = render(<SourceState source={reading} busy={false} />);
    expect(screen.getByText("Reading…")).toBeInTheDocument();
    expect(screen.queryByText(/rules/)).toBeNull();

    rerender(<SourceState source={reading} busy />);
    expect(screen.queryByText("Reading…")).toBeNull();
  });

  it("says nothing for an archived source: the Archived mark does", () => {
    const { container } = render(
      <SourceState source={source({ status: "PAUSED" })} busy={false} />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});

describe("a source's row status", () => {
  it("is Archived when archived, and Active when in use, errored or not", () => {
    const rows = buildKnowledgeRows({
      conventions: undefined,
      alwaysOn: undefined,
      memories: undefined,
      tree: {
        workspaceRoot: {
          sources: [
            source({ id: "a", status: "ACTIVE" }),
            source({ id: "b", status: "ERROR" }),
            source({ id: "c", status: "PAUSED" }),
          ],
        },
        spaces: [],
      },
    });

    expect(rows.map((row) => [row.id, row.status])).toEqual([
      ["a", "ACTIVE"],
      ["b", "ACTIVE"],
      ["c", "ARCHIVED"],
    ]);
  });
});
