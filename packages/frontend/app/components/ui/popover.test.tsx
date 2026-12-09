import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Popover, PopoverContent, PopoverTrigger } from "./popover";

function widthCaps(className?: string) {
  render(
    <Popover open>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent className={className}>A definition.</PopoverContent>
    </Popover>,
  );
  return screen
    .getByRole("dialog")
    .className.split(/\s+/)
    .filter((name) => /(^|:)max-w-/.test(name));
}

describe("PopoverContent", () => {
  it("keeps a caller's cap on every screen", () => {
    expect(widthCaps("w-auto max-w-[280px]")).toEqual(["max-w-[280px]"]);
  });

  it("adds no cap of its own: it is stock shadcn (w-72)", () => {
    expect(widthCaps()).toEqual([]);
  });
});
