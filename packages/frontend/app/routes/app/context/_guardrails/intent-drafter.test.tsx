// Guard rules from a sentence on /guardrails: the box drafts, the person ticks,
// and only the ticked rules (and the sentence, unless unticked) are saved.
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  GuardrailMatcher,
  IntentDraft,
  IntentDraftRequest,
} from "@/lib/api/guardrails";
import { SENTENCE_RULE } from "@/lib/edition-copy";

import { IntentBar, useIntentDrafter } from "./intent-drafter";

/** The page's two places: the bar, and the pane it opens beside the list. */
function BarWithPane({
  describe,
}: {
  describe: (matcher: GuardrailMatcher) => string;
}): React.ReactElement {
  const drafter = useIntentDrafter(describe);
  return (
    <>
      <IntentBar drafter={drafter} />
      {drafter.pane}
    </>
  );
}

let draftAnswer: IntentDraft;
const saveMutate = vi.fn();
const draftCalls: IntentDraftRequest[] = [];

vi.mock("@/lib/api/guardrails", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/guardrails")>();
  return {
    ...actual,
    useDraftFromIntent: () => ({
      isPending: false,
      mutate: (
        request: IntentDraftRequest,
        options: { onSuccess: (result: IntentDraft) => void },
      ) => {
        draftCalls.push(request);
        options.onSuccess(draftAnswer);
      },
    }),
    useSaveIntentGuardrails: () => ({ isPending: false, mutate: saveMutate }),
  };
});

const describeMatcher = (matcher: GuardrailMatcher): string =>
  "program" in matcher
    ? [matcher.program, ...(matcher.argv ?? [])].join(" ")
    : "other";

const IAM: IntentDraft = {
  outcome: "rules",
  rules: [
    {
      kind: "command",
      matcher: { program: "aws", argv: ["iam", "attach-role-policy"] },
      title: "Agents must never change AWS IAM.",
      reason: "Catches attaching a policy to a role.",
      wouldStop: ["aws iam attach-role-policy --role-name x"],
    },
    {
      kind: "command",
      matcher: { program: "aws", argv: ["iam", "create-user"] },
      title: "Agents must never change AWS IAM.",
      reason: "Catches creating a user.",
      wouldStop: [],
    },
  ],
  wouldPass: ["aws iam list-roles"],
  leftToTheRule: "A boto3 script that calls IAM.",
  questions: ["Should reading IAM be allowed?"],
  ruleText: "Agents must never change AWS IAM.",
};

/** Types in the page's bar and drafts, which opens the panel. */
function draftFor(sentence: string) {
  render(<BarWithPane describe={describeMatcher} />);
  fireEvent.change(
    screen.getByRole("textbox", { name: "What should your agents never do?" }),
    { target: { value: sentence } },
  );
  fireEvent.click(screen.getByRole("button", { name: "Draft rules" }));
}

beforeEach(() => {
  saveMutate.mockReset();
  draftCalls.length = 0;
  draftAnswer = IAM;
});

describe("IntentDrafter", () => {
  it("asks as a question on the page, and waits for a sentence", () => {
    render(<BarWithPane describe={describeMatcher} />);
    expect(
      screen.getByRole("heading", {
        name: "What should your agents never do?",
      }),
    ).toBeInTheDocument();
    // Never a dead grey button: on an empty field it puts the caret there.
    fireEvent.click(screen.getByRole("button", { name: "Draft rules" }));
    expect(draftCalls).toHaveLength(0);
    expect(
      screen.getByRole("textbox", {
        name: "What should your agents never do?",
      }),
    ).toHaveFocus();
  });

  it("drafts when the field is submitted with Enter", () => {
    render(<BarWithPane describe={describeMatcher} />);
    const box = screen.getByRole("textbox", {
      name: "What should your agents never do?",
    });
    fireEvent.change(box, { target: { value: "never change AWS IAM" } });
    fireEvent.submit(box);
    expect(draftCalls).toEqual([{ intent: "never change AWS IAM" }]);
  });

  it("drafts a prompt in one click", () => {
    render(<BarWithPane describe={describeMatcher} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Never force push to main" }),
    );
    expect(draftCalls).toEqual([{ intent: "Never force push to main" }]);
  });

  it("opens the panel and drafts once, from what was typed", () => {
    draftFor("never change AWS IAM");

    expect(
      screen.getByRole("complementary", { name: "Block by sentence" }),
    ).toBeInTheDocument();
    expect(draftCalls).toEqual([{ intent: "never change AWS IAM" }]);
  });

  it("shows each drafted rule, the question, where the line is, and what no pattern catches", () => {
    draftFor("never change AWS IAM");

    expect(screen.getByText("aws iam attach-role-policy")).toBeInTheDocument();
    expect(screen.getByText("aws iam create-user")).toBeInTheDocument();
    expect(
      screen.getByText("Should reading IAM be allowed?"),
    ).toBeInTheDocument();

    // Where the line is folds away, so the list stays short.
    expect(screen.queryByText("aws iam list-roles")).toBeNull();
    fireEvent.click(screen.getByText(/lets through and what it misses/));
    expect(screen.getByText("aws iam list-roles")).toBeInTheDocument();
    expect(
      screen.getByText(/A boto3 script that calls IAM\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/written by AI/)).toBeInTheDocument();
  });

  it("saves only the ticked rules, with the sentence as a rule", () => {
    draftFor("never change AWS IAM");

    fireEvent.click(screen.getByText("aws iam create-user"));
    fireEvent.click(screen.getByRole("button", { name: "Add 1 rule" }));

    expect(saveMutate).toHaveBeenCalledTimes(1);
    const [input] = saveMutate.mock.calls[0];
    expect(input.ruleText).toBe("Agents must never change AWS IAM.");
    expect(input.rules.map((r: { reason: string }) => r.reason)).toEqual([
      "Catches attaching a policy to a role.",
    ]);
  });

  it("redrafts from the last draft and the person's ask", () => {
    draftFor("never change AWS IAM");

    fireEvent.change(
      screen.getByLabelText("What should change in this draft?"),
      { target: { value: "focus on access keys" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Redraft" }));

    expect(draftCalls).toHaveLength(2);
    expect(draftCalls[0].refine).toBeUndefined();
    expect(draftCalls[1]).toEqual({
      intent: "never change AWS IAM",
      refine: {
        previous: ["aws iam attach-role-policy", "aws iam create-user"],
        feedback: "focus on access keys",
      },
    });
  });

  it("leaves the sentence's rule out when it is unticked", () => {
    draftFor("never change AWS IAM");

    fireEvent.click(
      screen.getByText(new RegExp(`Also save as a ${SENTENCE_RULE}`)),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add 2 rules" }));

    expect(saveMutate.mock.calls[0][0].ruleText).toBeNull();
  });

  it("offers the sentence's rule alone when no pattern can catch the sentence", () => {
    draftAnswer = { ...IAM, rules: [], questions: [], wouldPass: [] };
    draftFor("never be rude in a pull request");

    expect(
      screen.getByText(/No command, file or tool pattern can catch this/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: `Save ${SENTENCE_RULE}` }),
    ).toBeEnabled();
  });

  it("says so when the draft failed, and saves nothing", () => {
    draftAnswer = { outcome: "failed" };
    draftFor("never change AWS IAM");

    expect(screen.getByText(/could not draft rules/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add rules" })).toBeDisabled();
    expect(saveMutate).not.toHaveBeenCalled();
  });
});
