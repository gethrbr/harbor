import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SpaceReachResponse } from "@/lib/api/space-reach";

import { BulkRescopeDialog } from "./bulk-rescope-dialog";

const PLATFORM = "p_platform";
const FRONTEND = "p_frontend";

const REACH: SpaceReachResponse = {
  spaces: [
    { id: PLATFORM, name: "Platform", repos: 9 },
    { id: FRONTEND, name: "Frontend", repos: 3 },
  ],
  totalRepos: 46,
  unreachableRepos: 0,
  rescopeSentence: "This changes what these atoms reach, from now on.",
};

vi.mock("@/lib/api/space-reach", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/space-reach")>();
  return { ...actual, useSpaceReach: () => ({ data: REACH }) };
});

vi.mock("./multi-scope-picker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./multi-scope-picker")>();
  return {
    ...actual,
    MultiScopePicker: ({
      value,
      onChange,
    }: {
      value: { scopeLevel: string; spaceIds: string[] };
      onChange: (next: {
        scopeLevel: "WORKSPACE" | "PROJECT";
        spaceIds: string[];
      }) => void;
    }) => (
      <button
        type="button"
        data-testid="pick-two"
        data-current={value.spaceIds.join(",")}
        onClick={() =>
          onChange({ scopeLevel: "PROJECT", spaceIds: [PLATFORM, FRONTEND] })
        }
      >
        pick two Spaces
      </button>
    ),
  };
});

function renderDialog(props: Partial<Parameters<typeof BulkRescopeDialog>[0]>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onApply = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <BulkRescopeDialog
        open
        onOpenChange={vi.fn()}
        count={3}
        entityLabel="item"
        isPending={false}
        onApply={onApply}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { onApply };
}

const applyButton = (): HTMLButtonElement =>
  screen.getByRole("button", { name: /Apply to/ }) as HTMLButtonElement;

const pickTwoSpaces = (): void => {
  fireEvent.click(screen.getByTestId("pick-two"));
};

beforeEach(() => vi.clearAllMocks());

describe("the submit gate", () => {
  it("WORKSPACE is submittable immediately: it needs no target", () => {
    renderDialog({});
    expect(applyButton().disabled).toBe(false);
  });

  it("two Spaces with no memory selected submits the SET", () => {
    const { onApply } = renderDialog({});
    pickTwoSpaces();

    expect(applyButton().disabled).toBe(false);
    fireEvent.click(applyButton());
    expect(onApply).toHaveBeenCalledWith({
      scopeLevel: "PROJECT",
      spaceIds: [PLATFORM, FRONTEND],
    });
  });

  it("blocks a multi-target pick while a memory is selected, and says why", () => {
    const { onApply } = renderDialog({ singleTargetCount: 1 });
    pickTwoSpaces();

    expect(applyButton().disabled).toBe(true);
    fireEvent.click(applyButton());
    expect(onApply).not.toHaveBeenCalled();
    expect(
      screen.getByText(/can only carry one Space/, { exact: false }),
    ).toBeTruthy();
  });
});

describe("the sentence travels with the dialog", () => {
  it("names the reach and its consequence for the current selection", () => {
    renderDialog({});
    pickTwoSpaces();

    expect(screen.getByText("applies to Platform and Frontend")).toBeTruthy();
    expect(screen.queryByText("12 of 46 repos")).toBeNull();
    expect(screen.getByText(REACH.rescopeSentence)).toBeTruthy();
  });
});
