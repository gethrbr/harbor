import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AgentSettings,
  UnusedRetirePreview,
} from "@/lib/api/workspace-agent-settings";

import { BrainGovernanceTab } from "./brain-governance-tab";

const get = vi.hoisted(() => vi.fn());
const put = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/axios", () => ({ default: { get, put } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/components/ui/select", () => {
  return {
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      value: string;
      onValueChange: (v: string) => void;
      children: React.ReactNode;
    }) => (
      <select
        data-testid="policy-select"
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
      >
        {children}
      </select>
    ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => children,
    SelectItem: ({ value }: { value: string }) => (
      <option value={value}>{value}</option>
    ),
  };
});

const workspaceSettings: AgentSettings = {
  id: "s1",
  workspaceId: "w1",
  reviewPolicy: "high_risk",
  kgAutoMode: "hybrid",
  learnFromCorrections: true,
  unusedRuleRetireDays: null,
  unusedRuleRetireExemptKinds: [],
  unusedRuleRetireSetById: null,
  unusedRuleRetireSetAt: null,
  unusedRuleRetireSetByName: null,
  // a slice of the server's list: one reason that holds
  // in every mode, one Hybrid holds and Auto does not, and the mode itself.
  holdReasons: [
    {
      id: "secret",
      question: "run",
      sentence:
        "it contains what looks like a secret, such as a key or a token.",
      modes: ["manual", "hybrid", "auto"],
    },
    {
      id: "public_source",
      question: "trust",
      sentence:
        "it came through a channel anyone can send to, such as a Sentry error or an email.",
      modes: ["manual", "hybrid"],
    },
    {
      id: "manual",
      question: "asked",
      sentence: "a person reviews everything new (Manual).",
      modes: ["manual"],
    },
  ],
};

const preview: UnusedRetirePreview = {
  days: 90,
  measured: true,
  trackingSince: "2026-03-01T00:00:00.000Z",
  coveredThrough: "2026-09-17T00:00:00.000Z",
  availableFrom: "2026-05-30T00:00:00.000Z",
  activeRules: 50,
  eligibleCount: 38,
  // `sweepCap(50)`: the floor, and above the 38 eligible, so the cap sentence
  // stays off in every test that does not deliberately turn it on.
  perRunCap: 50,
  exemptCount: 12,
  exemptByReason: { "always-on": 12 },
  rules: [
    {
      kind: "CONVENTION",
      id: "c1",
      label: "Deploy notes go in the release channel.",
      scopeLevel: "WORKSPACE",
      lastSignOfLife: "2026-06-02T00:00:00.000Z",
      lastServedAt: "2026-06-02T00:00:00.000Z",
    },
  ],
  rulesTruncated: false,
};

function renderTab() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BrainGovernanceTab workspaceId="w1" />
    </QueryClientProvider>,
  );
}

/** Serve `stored` as the person settings, and `previewData` as the preview. */
function serve(
  stored: Partial<AgentSettings>,
  previewData: Promise<unknown> = Promise.resolve({ data: { data: preview } }),
) {
  get.mockImplementation((url: string) => {
    if (url.includes("unused-retire-preview")) return previewData;
    return Promise.resolve({
      data: {
        data: { ...workspaceSettings, ...stored },
      },
    });
  });
}

beforeEach(() => {
  get.mockReset();
  put.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  serve({});
  put.mockResolvedValue({ data: { data: workspaceSettings } });
});

describe("Brain governance: the settings", () => {
  // the toggle reads the saved setting and writes the
  // flip at once. Only the flip: `reviewPolicy` rides with the mode alone, or
  // this save would turn a stored Manual (`all`) into Hybrid.
  it("shows the learn-from-corrections toggle and writes a flip", async () => {
    serve({ learnFromCorrections: true });
    renderTab();
    const toggle = await screen.findByRole("switch", {
      name: "Learn from corrections",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]?.[1]).toEqual({ learnFromCorrections: false });
    expect(toast.success).toHaveBeenCalledWith(
      "Corrections are no longer read.",
    );
  });

  it("renders the toggle off when the setting is off", async () => {
    serve({ learnFromCorrections: false });
    renderTab();
    const toggle = await screen.findByRole("switch", {
      name: "Learn from corrections",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("renders the one capture dial and none of the retired policies", async () => {
    renderTab();

    // The control. Without it, every absence below is free.
    expect(
      await screen.findByText("How captures flow into memory"),
    ).toBeTruthy();
    expect(screen.queryByText("Always require review for")).toBeNull();
    expect(screen.getByText(/a capture waits for review when/)).toBeTruthy();

    expect(screen.queryByText("Enable AI Agents")).toBeNull();
    expect(screen.queryByText("Who can use agents")).toBeNull();
    expect(screen.queryByText(/Max concurrent runs/)).toBeNull();
    expect(screen.queryByText(/Max daily runs/)).toBeNull();
    expect(screen.queryByText(/Board chat/)).toBeNull();
  });

  it("titles both of its sections", async () => {
    const { container } = renderTab();
    await screen.findByText("How captures flow into memory");

    const sections = [...container.querySelectorAll("section")];
    expect(sections).toHaveLength(2);
    expect(sections.map((s) => s.querySelector("h2")?.textContent)).toEqual([
      "Capture mode",
      "Unused rules",
    ]);
  });

  it("writes ONLY the dial that changed, the moment it changes", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");

    // No Save at all, and nothing written on arrival: a page that posted on
    // every visit would re-write the policy each time someone with manage rights looked at it.
    expect(screen.queryByRole("button", { name: /save/i })).toBeNull();
    expect(put).not.toHaveBeenCalled();

    fireEvent.change(screen.getAllByTestId("policy-select")[0], {
      target: { value: "auto" },
    });

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const [, body] = put.mock.calls[0];
    expect(body).toEqual({ reviewPolicy: "high_risk", kgAutoMode: "auto" });
    // `toEqual` already proves this; naming the five makes a future widening
    // fail with a message that says which policy came back.
    expect(body).not.toHaveProperty("agentsEnabled");
    expect(body).not.toHaveProperty("allowedMode");
    expect(body).not.toHaveProperty("maxConcurrentRunsPerUser");
    expect(body).not.toHaveProperty("maxDailyRunsPerUser");
    expect(body).not.toHaveProperty("chatWritePolicy");

    // What is now true, not "updated".
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Capture mode set to Auto."),
    );
  });

  it("re-reads the server once the last save settles", async () => {
    let stored: Partial<AgentSettings> = {};
    serve(stored);
    put.mockImplementation(
      async (_url: string, body: Partial<AgentSettings>) => {
        if ("learnFromCorrections" in body) throw new Error("500");
        // Another tab turned the window on meanwhile.
        stored = { ...stored, ...body, unusedRuleRetireDays: 180 };
        serve(stored);
        return { data: { data: { ...workspaceSettings, ...stored } } };
      },
    );
    renderTab();
    await screen.findByText("How captures flow into memory");
    const mode = screen.getAllByTestId("policy-select")[0];
    const toggle = screen.getByRole("switch", {
      name: "Learn from corrections",
    });

    fireEvent.change(mode, { target: { value: "auto" } });
    fireEvent.click(toggle);

    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[0][1]).toEqual({
      reviewPolicy: "high_risk",
      kgAutoMode: "auto",
    });
    expect(put.mock.calls[1][1]).toEqual({ learnFromCorrections: false });
    await waitFor(() =>
      expect(screen.getAllByTestId("policy-select")[1]).toHaveValue("180"),
    );
    expect(mode).toHaveValue("auto");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("puts the dial back when the save fails", async () => {
    put.mockRejectedValue(new Error("500"));
    renderTab();
    await screen.findByText("How captures flow into memory");
    const mode = screen.getAllByTestId("policy-select")[0];

    fireEvent.change(mode, { target: { value: "auto" } });

    // The control: it did move, so the revert below is a revert.
    expect(mode).toHaveValue("auto");
    await waitFor(() => expect(mode).toHaveValue("hybrid"));
    expect(toast.error).toHaveBeenCalledWith(
      "Couldn't save that setting",
      expect.objectContaining({ duration: 8000 }),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("Brain governance: one dial over the stored pair", () => {
  it("opens a stored Hybrid + every-capture workspace on Manual, and writes nothing", async () => {
    serve({ kgAutoMode: "hybrid", reviewPolicy: "all" });
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(screen.getAllByTestId("policy-select")[0]).toHaveValue("manual");
    expect(put).not.toHaveBeenCalled();
  });

  it("picking Hybrid clears a stored every-capture policy", async () => {
    serve({ kgAutoMode: "hybrid", reviewPolicy: "all" });
    renderTab();
    await screen.findByText("How captures flow into memory");

    fireEvent.change(screen.getAllByTestId("policy-select")[0], {
      target: { value: "hybrid" },
    });

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1]).toMatchObject({
      kgAutoMode: "hybrid",
      reviewPolicy: "high_risk",
    });
  });
});

describe("Brain governance: what waits for review", () => {
  it("lists each reason that holds in Hybrid, and not the mode itself", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(screen.getByText(/looks like a secret/)).toBeTruthy();
    expect(screen.getByText(/anyone can send to/)).toBeTruthy();
    expect(screen.queryByText(/reviews everything new/)).toBeNull();
    expect(screen.getByText(/marked as not yet reviewed/)).toBeTruthy();
    expect(screen.queryByText(/archived after/)).toBeNull();
  });

  it("drops a reason Auto lets through", async () => {
    serve({ kgAutoMode: "auto", reviewPolicy: "high_risk" });
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(screen.getByText(/looks like a secret/)).toBeTruthy();
    expect(screen.queryByText(/anyone can send to/)).toBeNull();
  });

  it("lists nothing on Manual, where everything waits", async () => {
    serve({ kgAutoMode: "manual", reviewPolicy: "high_risk" });
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(screen.queryByText(/a capture waits for review when/)).toBeNull();
    expect(screen.queryByText(/looks like a secret/)).toBeNull();
  });

  it("follows the dial as it moves", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");

    fireEvent.change(screen.getAllByTestId("policy-select")[0], {
      target: { value: "auto" },
    });

    await waitFor(() =>
      expect(screen.queryByText(/anyone can send to/)).toBeNull(),
    );
  });
});

describe("Brain governance: the retired privacy claim stays retired", () => {
  it.each([
    ["the seeded setting (Hybrid)", false],
    ["Manual (what “Every capture” became)", true],
  ])(
    "prints no personal-preference exemption under %s",
    async (_, switchToAll) => {
      renderTab();
      expect(
        await screen.findByText("How captures flow into memory"),
      ).toBeTruthy();

      if (switchToAll) {
        fireEvent.change(screen.getAllByTestId("policy-select")[0], {
          target: { value: "manual" },
        });
        await waitFor(() =>
          expect(screen.getAllByTestId("policy-select")[0]).toHaveValue(
            "manual",
          ),
        );
      }

      expect(
        screen.queryByText("Personal preferences are handled separately"),
      ).toBeNull();
      expect(
        screen.queryByText(/only ever visible to the person who recorded it/),
      ).toBeNull();
      expect(
        screen.queryByText(/each person approves their own in Review/),
      ).toBeNull();
      expect(
        screen.queryByText(/goes straight into their own memory/),
      ).toBeNull();
      // The weakest form of the same promise, and the one a future author is
      // most likely to write: any hint that these dials spare a personal note.
      expect(screen.queryByText(/personal preference/i)).toBeNull();
    },
  );
});

describe("Brain governance: retire rules agents don't use", () => {
  const retireSelect = () => screen.getAllByTestId("policy-select")[1];

  it("says nothing about retirement while the policy is Never", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(screen.getByText("Archive rules agents don’t use")).toBeTruthy();
    expect(screen.queryByText(/would be archived\./)).toBeNull();
    expect(screen.queryByText(/Runs every Sunday/)).toBeNull();
  });

  it("previews what the window archives, and says what a run does", async () => {
    // Saved at 90, so the line under the Select is read with no dialog open.
    serve({ unusedRuleRetireDays: 90 });
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(await screen.findByText(/would be archived\./)).toBeTruthy();
    expect(screen.getByText("38")).toBeTruthy();
    expect(screen.getByText(/Runs every Sunday/)).toBeTruthy();
    // The cap and the order, which is the half someone with manage rights cannot infer from the
    // count above it.
    expect(screen.getByText(/quiet longest go first/)).toBeTruthy();
    expect(screen.getByText(/capped/)).toBeTruthy();
    expect(screen.queryByText(/weekly sweep is not live/)).toBeNull();
  });

  it("lists the rules behind “See them”", async () => {
    serve({ unusedRuleRetireDays: 90 });
    renderTab();
    await screen.findByText("How captures flow into memory");

    fireEvent.click(await screen.findByRole("button", { name: "See them" }));

    expect(
      screen.getByText("Deploy notes go in the release channel."),
    ).toBeTruthy();
  });

  it("says WHEN the record will be long enough instead of showing a zero", async () => {
    // A workspace measured for six weeks has no answer for 90 days. Rendering
    // "0 rules are eligible" there reads as "nothing to clean up", which is the
    // opposite of the truth.
    get.mockImplementation((url: string) => {
      if (url.includes("unused-retire-preview")) {
        return Promise.resolve({
          data: {
            data: {
              ...preview,
              measured: false,
              eligibleCount: 0,
              trackingSince: "2026-09-16T00:00:00.000Z",
              availableFrom: "2026-12-15T00:00:00.000Z",
              rules: [],
            },
          },
        });
      }
      return Promise.resolve({
        data: { data: workspaceSettings },
      });
    });

    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "90" } });

    expect(
      await screen.findByText(/We started recording which rules reach agents/),
    ).toBeTruthy();
    expect(screen.queryByText(/would be archived\./)).toBeNull();
  });

  it("offers no exemptions until the policy is on", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(screen.queryByText("Never archive these kinds")).toBeNull();

    fireEvent.change(retireSelect(), { target: { value: "90" } });

    expect(await screen.findByText("Never archive these kinds")).toBeTruthy();
  });

  it("saves a ticked kind the moment it is ticked", async () => {
    serve({ unusedRuleRetireDays: 90 });
    renderTab();
    await screen.findByText("How captures flow into memory");

    fireEvent.click(await screen.findByLabelText(/Gotchas/));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1]).toEqual({
      unusedRuleRetireExemptKinds: ["GOTCHA"],
    });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Gotchas are never archived."),
    );
  });

  it("unticks the box again when that save fails", async () => {
    serve({ unusedRuleRetireDays: 90 });
    put.mockRejectedValue(new Error("500"));
    renderTab();
    await screen.findByText("How captures flow into memory");

    const gotchas = await screen.findByLabelText(/Gotchas/);
    fireEvent.click(gotchas);

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByLabelText(/Gotchas/)).toHaveAttribute(
        "aria-checked",
        "false",
      ),
    );
    expect(toast.error).toHaveBeenCalled();
  });

  it("never writes an unconfirmed window with another change", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "90" } });
    await screen.findByRole("button", { name: "Turn it on" });

    // Behind the dialog, so not a click a person can make; the guard holds
    // even for one that gets through.
    fireEvent.click(screen.getByLabelText(/Gotchas/));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    // A save carries only its own field now, so the window cannot ride in.
    expect(put.mock.calls[0][1]).toEqual({
      unusedRuleRetireExemptKinds: ["GOTCHA"],
    });
  });

  it("re-prices the preview against the kinds ticked", async () => {
    serve({ unusedRuleRetireDays: 90 });
    renderTab();
    await screen.findByText("How captures flow into memory");

    const previewUrls = (): string[] =>
      get.mock.calls
        .map((call) => call[0] as string)
        .filter((url) => url.includes("unused-retire-preview"));

    await waitFor(() => expect(previewUrls().length).toBeGreaterThan(0));
    // Sent even when nothing is ticked: omitting it would make the server fall
    // back to the STORED list, which is the bug in the other direction.
    expect(previewUrls().at(-1)).toContain("exempt=");
    expect(previewUrls().at(-1)).not.toContain("GOTCHA");

    fireEvent.click(await screen.findByLabelText(/Gotchas/));

    await waitFor(() =>
      expect(previewUrls().at(-1)).toContain("exempt=GOTCHA"),
    );
    // …and the window is the one on screen, so both halves of the policy
    // reached the same request.
    expect(previewUrls().at(-1)).toContain("days=90");
  });

  it("turning it ON asks first, and saves only on confirm", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "90" } });

    expect(
      await screen.findByText(/38 rules would be archived today/),
    ).toBeTruthy();
    expect(put).not.toHaveBeenCalled();

    // The server holds the window once the save lands, and the form re-reads
    // the server when the last save settles.
    serve({ unusedRuleRetireDays: 90 });
    fireEvent.click(screen.getByRole("button", { name: "Turn it on" }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1]).toMatchObject({ unusedRuleRetireDays: 90 });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Unused rules are archived after 90 days.",
      ),
    );
    // Confirming closes the dialog on the window it confirmed, not on the one
    // it replaced.
    expect(retireSelect()).toHaveValue("90");
  });

  it("Cancel puts the window back and writes nothing", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "90" } });

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(retireSelect()).toHaveValue("never"));
    expect(put).not.toHaveBeenCalled();
  });

  /**
   * The three tests below are one bug each, and they all live in the same
   * expression: `preview?.measured ? preview.eligibleCount : null`, whose
   * `null` branch printed a specific claim about this workspace's ledger.
   */
  it("does not blame the serve record when the preview REQUEST failed", async () => {
    get.mockImplementation((url: string) => {
      if (url.includes("unused-retire-preview")) {
        return Promise.reject(new Error("500"));
      }
      return Promise.resolve({
        data: { data: workspaceSettings },
      });
    });

    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "90" } });

    expect((await screen.findAllByText(/could not check/)).length).toBe(2);
    expect(
      screen.queryByText(
        /has not been recording which rules reach agents for 90 days/,
      ),
    ).toBeNull();
    // Still confirmable, because a failing GET must not lock someone with manage rights out of a
    // setting whose first run does its own count anyway.
    expect(
      screen.getByRole("button", { name: "Turn it on" }),
    ).not.toBeDisabled();
  });

  it("does not blame it while the preview is still IN FLIGHT, and will not confirm either", async () => {
    get.mockImplementation((url: string) => {
      if (url.includes("unused-retire-preview")) {
        return new Promise(() => {});
      }
      return Promise.resolve({
        data: { data: workspaceSettings },
      });
    });

    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "90" } });

    const confirm = await screen.findByRole("button", { name: "Turn it on" });
    expect(
      screen.queryByText(
        /has not been recording which rules reach agents for 90 days/,
      ),
    ).toBeNull();
    // Approving a number that is about to appear underneath you is not
    // approving anything.
    expect(confirm).toBeDisabled();
  });

  it("names the per-run cap once the backlog is bigger than it", async () => {
    // Saved at 90, so the line under the Select is read with no dialog
    // repeating it.
    serve(
      { unusedRuleRetireDays: 90 },
      Promise.resolve({
        data: {
          data: {
            ...preview,
            activeRules: 900,
            eligibleCount: 412,
            perRunCap: 90,
          },
        },
      }),
    );

    renderTab();
    await screen.findByText("How captures flow into memory");

    // 412 is the backlog; 90 is the Sunday. Someone with manage rights told only the first has
    // been told the wrong number.
    expect(
      await screen.findByText(/first run takes the 90 that have been quiet/),
    ).toBeTruthy();
  });

  it("NARROWING 180 → 60 asks first: it is the move that retires the most", async () => {
    get.mockImplementation((url: string) => {
      if (url.includes("unused-retire-preview")) {
        return Promise.resolve({ data: { data: preview } });
      }
      return Promise.resolve({
        data: {
          data: { ...workspaceSettings, unusedRuleRetireDays: 180 },
        },
      });
    });

    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "60" } });

    expect(await screen.findByText(/archives more, not fewer/)).toBeTruthy();
    expect(put).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Narrow to 60 days" }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1]).toMatchObject({ unusedRuleRetireDays: 60 });
  });

  it("WIDENING 60 → 180 does not ask: a longer window retires strictly fewer", async () => {
    get.mockImplementation((url: string) => {
      if (url.includes("unused-retire-preview")) {
        return Promise.resolve({ data: { data: preview } });
      }
      return Promise.resolve({
        data: {
          data: { ...workspaceSettings, unusedRuleRetireDays: 60 },
        },
      });
    });

    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "180" } });

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1]).toMatchObject({ unusedRuleRetireDays: 180 });
    expect(screen.queryByRole("button", { name: /Narrow/ })).toBeNull();
  });

  it("names who set the live policy, and when", async () => {
    get.mockImplementation((url: string) => {
      if (url.includes("unused-retire-preview")) {
        return Promise.resolve({ data: { data: preview } });
      }
      return Promise.resolve({
        data: {
          data: {
            ...workspaceSettings,
            unusedRuleRetireDays: 90,
            unusedRuleRetireSetById: "usr_dana",
            unusedRuleRetireSetAt: "2026-09-12T10:00:00.000Z",
            unusedRuleRetireSetByName: "Dana Cohen",
          },
        },
      });
    });

    renderTab();

    expect(await screen.findByText(/^Set on .+\.$/)).toBeTruthy();
  });

  it("says nothing about an author while the policy is Never", async () => {
    renderTab();
    await screen.findByText("How captures flow into memory");

    expect(screen.queryByText(/set this on/)).toBeNull();
  });

  it("turning it OFF does not ask: no rule can leave recall by switching it off", async () => {
    get.mockImplementation((url: string) => {
      if (url.includes("unused-retire-preview")) {
        return Promise.resolve({ data: { data: preview } });
      }
      return Promise.resolve({
        data: {
          data: { ...workspaceSettings, unusedRuleRetireDays: 90 },
        },
      });
    });

    renderTab();
    await screen.findByText("How captures flow into memory");
    fireEvent.change(retireSelect(), { target: { value: "never" } });

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1]).toMatchObject({ unusedRuleRetireDays: null });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Unused rules are never archived.",
      ),
    );
  });
});

describe("Brain governance when the settings read failed", () => {
  beforeEach(() => {
    get.mockImplementation((url: string) => {
      if (url.endsWith("/agent-settings")) {
        return Promise.reject(new Error("500"));
      }
      if (url.includes("unused-retire-preview")) {
        return Promise.resolve({ data: { data: preview } });
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });
  });

  it("says the read failed instead of showing invented values", async () => {
    renderTab();

    expect(
      await screen.findByTestId("brain-governance-read-failed"),
    ).toBeTruthy();
    // The mode this workspace is really on is `hybrid`. Nothing may be on
    // screen claiming otherwise.
    expect(screen.queryByText("Manual")).toBeNull();
    expect(screen.queryByTestId("policy-select")).toBeNull();
  });

  it("offers a retry rather than a Save that can never enable", async () => {
    renderTab();

    expect(
      await screen.findByRole("button", { name: /try again/i }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});
