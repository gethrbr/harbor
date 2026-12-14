import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";

describe("a submenu", () => {
  it("opens outside its menu, so the menu's blur and clip never hide it", async () => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent aria-label="Row">
          <DropdownMenuItem>Mark as done</DropdownMenuItem>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>Snooze</DropdownMenuSubTrigger>
            <DropdownMenuSubContent aria-label="Snooze until">
              <DropdownMenuItem>Tomorrow</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Open" }), {
      button: 0,
      ctrlKey: false,
    });
    const tomorrow = await screen.findByText("Tomorrow");
    const menu = screen.getByText("Mark as done").closest('[role="menu"]');
    expect(menu).not.toBe(null);
    expect(menu?.contains(tomorrow)).toBe(false);
  });
});
