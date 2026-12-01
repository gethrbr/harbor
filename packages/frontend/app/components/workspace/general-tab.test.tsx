/**
 * Settings › General in the local edition: the name and description save on
 * the workspace.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Workspace } from "@/lib/types/interfaces";

const update = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
}));

vi.mock("../../lib/api/workspace", () => ({
  useUpdateWorkspace: () => update,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key,
  }),
}));

import { GeneralTab } from "./general-tab";

const workspace = {
  id: "ws_1",
  name: "Acme",
  description: null,
  timezone: "UTC",
  workingDays: [1, 2, 3, 4, 5],
  workingHoursStart: "09:00",
  workingHoursEnd: "17:00",
} as unknown as Workspace;

beforeEach(() => {
  update.mutate.mockReset();
});

describe("GeneralTab", () => {
  it("shows the saved name and saves a changed one on the workspace", async () => {
    render(<GeneralTab workspace={workspace} />);
    const name = screen.getByLabelText(
      "general.workspaceName",
    ) as HTMLInputElement;
    expect(name.value).toBe("Acme");

    fireEvent.change(name, { target: { value: "Acme Labs" } });
    fireEvent.submit(name.closest("form") as HTMLFormElement);

    await waitFor(() =>
      expect(update.mutate).toHaveBeenCalledWith(
        { workspaceId: "ws_1", data: { name: "Acme Labs", description: "" } },
        expect.anything(),
      ),
    );
  });

  it("shows only the local workspace controls", () => {
    render(<GeneralTab workspace={workspace} />);
    expect(screen.queryByText("general.workspaceImage")).toBeNull();
    expect(screen.queryByText("general.workSchedule")).toBeNull();
    expect(screen.queryByText("general.leave.title")).toBeNull();
    expect(screen.queryByText("general.delete.title")).toBeNull();
  });
});
