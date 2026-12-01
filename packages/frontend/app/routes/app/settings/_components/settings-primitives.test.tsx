import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

import { SettingsRow } from "./settings-primitives";

describe("SettingsRow", () => {
  it("names a field by its label and describes it by its description", () => {
    render(
      <SettingsRow
        label="Notify when a session finishes"
        description="Also ping me when an agent completes a turn."
        control={(field) => <Switch {...field} />}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "Notify when a session finishes",
    });
    expect(toggle).toHaveAccessibleDescription(
      "Also ping me when an agent completes a turn.",
    );
  });

  it("describes nothing when the row has no description", () => {
    render(
      <SettingsRow
        label="Timezone"
        control={(field) => <Switch {...field} />}
      />,
    );

    expect(
      screen.getByRole("switch", { name: "Timezone" }),
    ).not.toHaveAttribute("aria-describedby");
  });

  it("leaves a button its own name", () => {
    render(
      <SettingsRow
        label="Email"
        description="ada@example.com"
        control={<Button>Change email</Button>}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Change email" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Email").tagName).toBe("DIV");
  });
});
