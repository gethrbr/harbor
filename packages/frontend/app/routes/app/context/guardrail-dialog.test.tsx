// The New guardrail dialog, for a person who does not know how a rule is
// stored: one command box, three plain choices, and the rest under More
// options. The rule it saves is the same one the three boxes used to make.
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderAt } from "@/components/km/test-kit";

import { GuardrailDialog } from "./guardrails";

interface CreateCall {
  input: {
    title: string;
    matcher: { program?: string; argv?: string[]; flags?: string[] };
  };
}

const hoisted = vi.hoisted(() => ({
  create: vi.fn(),
  setMode: vi.fn(),
}));

vi.mock("@/lib/api/guardrails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/guardrails")>()),
  useCreateGuardrail: () => ({
    isPending: false,
    mutate: (
      input: CreateCall["input"],
      options: { onSuccess: (created: { id: string }) => void },
    ) => {
      hoisted.create(input);
      options.onSuccess({ id: "new-1" });
    },
  }),
  useUpdateGuardrail: () => ({ isPending: false, mutate: vi.fn() }),
  useSetGuardrailMode: () => ({ mutate: hoisted.setMode }),
}));

function openDialog(): void {
  renderAt("/guardrails", [
    {
      path: "/guardrails",
      element: <GuardrailDialog open onOpenChange={() => undefined} />,
    },
  ]);
}

function fill(command: string, sentence: string): void {
  fireEvent.change(
    screen.getByLabelText("What should your agents never run?"),
    {
      target: { value: command },
    },
  );
  fireEvent.change(screen.getByLabelText("What it tells the agent"), {
    target: { value: sentence },
  });
}

describe("New guardrail", () => {
  beforeEach(() => {
    hoisted.create.mockClear();
    hoisted.setMode.mockClear();
  });

  it("asks in plain words, with no modes, matcher boxes or placeholders on the surface", () => {
    openDialog();
    expect(
      screen.getByLabelText("What should your agents never run?"),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Block it/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.getByRole("radio", { name: /Ask me first/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: /Just tell me when it happens/ }),
    ).toBeInTheDocument();
    const text = document.body.textContent ?? "";
    for (const word of [
      "Observe",
      "Hold",
      "Program",
      "Subcommand",
      "Flags",
      "{{targets}}",
    ]) {
      expect(text).not.toContain(word);
    }
    // The advanced fields are one click away.
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    expect(screen.getByLabelText("Any of these flags")).toBeInTheDocument();
    expect(document.body.textContent).toContain("{{targets}}");
  });

  it("splits the one command into the rule it always stored, then asks first", () => {
    openDialog();
    fill("git push --force origin", "Never overwrite the remote branch");
    fireEvent.click(screen.getByRole("radio", { name: /Ask me first/ }));
    fireEvent.click(screen.getByRole("button", { name: "Ask me first" }));
    expect(hoisted.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Never overwrite the remote branch",
        matcher: expect.objectContaining({
          program: "git",
          argv: ["push", "origin"],
          flags: ["--force"],
        }),
      }),
    );
    expect(hoisted.setMode).toHaveBeenCalledWith({
      guardrailId: "new-1",
      mode: "HOLD",
    });
  });

  it("Just tell me when it happens leaves the new rule counting, with no mode change", () => {
    openDialog();
    fill("npm publish", "Releases go through CI");
    fireEvent.click(
      screen.getByRole("radio", { name: /Just tell me when it happens/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start counting" }));
    expect(hoisted.create).toHaveBeenCalledTimes(1);
    expect(hoisted.setMode).not.toHaveBeenCalled();
  });

  it("opens on a command from a chat as the agent ran it, and saves through the same create and mode change", () => {
    renderAt("/threads", [
      {
        path: "/threads",
        element: (
          <GuardrailDialog
            fromCommand={{
              command: "git push --force origin",
              title: "Releases go through CI",
              mode: "HOLD",
            }}
            open
            onOpenChange={() => undefined}
          />
        ),
      },
    ]);
    expect(
      screen.getByLabelText("What should your agents never run?"),
    ).toHaveValue("git push --force origin");
    expect(screen.getByLabelText("What it tells the agent")).toHaveValue(
      "Releases go through CI",
    );
    expect(screen.getByRole("radio", { name: /Ask me first/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Ask me first" }));
    expect(hoisted.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Releases go through CI",
        matcher: expect.objectContaining({
          program: "git",
          argv: ["push", "origin"],
          flags: ["--force"],
        }),
      }),
    );
    expect(hoisted.setMode).toHaveBeenCalledWith({
      guardrailId: "new-1",
      mode: "HOLD",
    });
  });
});
