import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentCatalog, ThreadUsage } from "./model";
import {
  AgentModelPicker,
  modelLabel,
  pickRows,
  ranOnModel,
  versionNumber,
} from "./model-picker";
import { readRecentModels, rememberModel } from "./recent-models";

const catalog: AgentCatalog = {
  agents: [
    {
      vendor: "claude",
      name: "Claude Code",
      installed: true,
      version: "2.1.337",
      models: [
        { id: "sonnet", label: "Sonnet" },
        { id: "opus", label: "Opus" },
      ],
      defaultModel: null,
    },
    {
      vendor: "codex",
      name: "Codex",
      installed: true,
      version: "0.172.0",
      models: [{ id: "gpt-5-codex", label: "gpt-5-codex" }],
      defaultModel: "gpt-5-codex",
    },
    {
      vendor: "gemini",
      name: "Gemini CLI",
      installed: false,
      version: null,
      models: [],
      defaultModel: null,
    },
  ],
};

vi.mock("@/components/km/threads/model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({ agentCatalog: () => Promise.resolve(catalog) }),
}));

function renderPicker(
  props: Partial<React.ComponentProps<typeof AgentModelPicker>> = {},
): ReturnType<typeof vi.fn> {
  const onPick = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AgentModelPicker
        vendor="claude"
        model={null}
        onPick={onPick}
        {...props}
      />
    </QueryClientProvider>,
  );
  return onPick;
}

describe("modelLabel", () => {
  it("names the picked model, else the person's default, else the agent's", () => {
    const [claude, codex] = catalog.agents;
    expect(modelLabel(claude, "opus")).toBe("Opus");
    expect(modelLabel(codex, null)).toBe("gpt-5-codex");
    expect(modelLabel(claude, null)).toBe("Default model");
  });
});

describe("the model a chat ran on", () => {
  const usage = (...models: (string | null)[]) =>
    ({
      turns: models.map((model) => ({ model })),
    }) as unknown as ThreadUsage;
  const [base, codex] = catalog.agents;
  const withFable = {
    ...base,
    models: [{ id: "fable", label: "Fable" }, ...base.models],
  };

  it("is the newest turn's model, as one of the agent's models when it names one", () => {
    expect(
      ranOnModel(withFable, usage("claude-opus-5-5", "claude-fable-5-2")),
    ).toBe("fable");
    expect(ranOnModel(codex, usage("gpt-5-codex"))).toBe("gpt-5-codex");
    expect(ranOnModel(codex, usage("gpt-7-sol"))).toBe("gpt-7-sol");
  });

  it("passes over turns that name no model, and says nothing for none", () => {
    expect(
      ranOnModel(withFable, usage("claude-fable-5-2", "<synthetic>", null)),
    ).toBe("fable");
    expect(ranOnModel(withFable, null)).toBeNull();
    expect(ranOnModel(withFable, usage())).toBeNull();
  });

  it("is what the box names for a chat with no model picked, over the setting", async () => {
    catalog.agents[0] = { ...withFable, defaultModel: "opus" };
    try {
      renderPicker({ usage: usage("claude-fable-5-2") });
      expect(
        await screen.findByRole("button", { name: "Claude Code, Fable" }),
      ).toBeTruthy();
    } finally {
      catalog.agents[0] = base;
    }
  });
});

describe("AgentModelPicker", () => {
  it("picks a model of the agent", async () => {
    const onPick = renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Opus/ }));
    expect(onPick).toHaveBeenCalledWith("claude", "opus");
  });

  it("keeps an open chat on its agent and says why", async () => {
    const onPick = renderPicker({ lockedTo: "claude" });
    fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Codex/ }));
    expect(
      screen.getByText(/Switching agents inside a chat comes later/),
    ).toBeTruthy();
    expect(screen.queryByRole("option")).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
  });

  it("says when an agent is not installed", async () => {
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Gemini CLI/ }));
    expect(
      screen.getByText("Gemini CLI is not installed on this Mac."),
    ).toBeTruthy();
  });
});

beforeEach(() => window.localStorage.clear());

const open = async (): Promise<HTMLElement> => {
  fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }));
  return screen.findByRole("combobox", { name: "Search models" });
};

describe("AgentModelPicker keys", () => {
  it("moves with Up and Down and picks with Enter", async () => {
    const onPick = renderPicker();
    const search = await open();
    // The picked model (the default) is lit first; Down goes to Sonnet.
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(search.getAttribute("aria-activedescendant")).toBe(
      "claude-models-1",
    );
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("claude", "sonnet");
  });

  it("searches as you type and Enter takes the first match", async () => {
    const onPick = renderPicker();
    const search = await open();
    fireEvent.change(search, { target: { value: "opu" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("claude", "opus");
  });

  it("changes agent with Left and Right while the search is empty", async () => {
    renderPicker();
    const search = await open();
    fireEvent.keyDown(search, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Codex" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByRole("listbox", { name: "Codex models" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Claude Code" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });
});

describe("AgentModelPicker recent models", () => {
  it("puts the models picked last at the top", async () => {
    rememberModel({ vendor: "claude", model: "sonnet" });
    rememberModel({ vendor: "claude", model: "opus" });
    renderPicker();
    await open();
    expect(screen.getByText("Used lately")).toBeInTheDocument();
    const names = screen
      .getAllByRole("option")
      .map((row) => row.textContent ?? "");
    expect(names[0]).toMatch(/^Opus/);
    expect(names[1]).toMatch(/^Sonnet/);
    expect(names[2]).toMatch(/^Default/);
  });

  it("remembers a pick for next time", async () => {
    renderPicker();
    await open();
    fireEvent.click(screen.getByRole("option", { name: /Opus/ }));
    expect(readRecentModels()[0]).toEqual({ vendor: "claude", model: "opus" });
  });
});

describe("pickRows", () => {
  const claude = catalog.agents[0]!;
  it("keeps the default first and drops it from a search", () => {
    expect(pickRows(claude, "", []).rest.map((r) => r.model)).toEqual([
      null,
      "sonnet",
      "opus",
    ]);
    expect(pickRows(claude, "default", []).rest).toEqual([]);
  });

  it("lists another agent's recent picks under that agent only", () => {
    const rows = pickRows(claude, "", [{ vendor: "codex", model: "gpt-5" }]);
    expect(rows.recent).toEqual([]);
  });

  it("puts models the account cannot use last, says so, and never among the recent ones", () => {
    const codex = {
      vendor: "codex",
      name: "Codex",
      installed: true,
      version: "0.172.0",
      models: [
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", onAccount: false as const },
        { id: "gpt-6-luna", label: "GPT-6 Luna" },
        { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
      ],
      defaultModel: "gpt-6-luna",
      settingNotOnAccount: "gpt-6.2-sol",
    };
    const rows = pickRows(codex, "", [
      { vendor: "codex", model: "gpt-6.2-sol" },
      { vendor: "codex", model: "gpt-5.6-luna" },
    ]);
    expect(rows.recent.map((r) => r.model)).toEqual(["gpt-5.6-luna"]);
    expect(rows.rest.map((r) => [r.model, r.note])).toEqual([
      [null, "your setting, gpt-6.2-sol, is not on this account"],
      ["gpt-6-luna", "gpt-6-luna"],
      ["gpt-6.2-sol", "Not on your plan"],
    ]);
  });
});

describe("a model the account cannot use, in the picker", () => {
  const codexAsListed = catalog.agents[1]!;
  afterEach(() => {
    catalog.agents[1] = codexAsListed;
  });
  beforeEach(() => {
    catalog.agents[1] = {
      ...catalog.agents[1]!,
      models: [
        { id: "gpt-6-luna", label: "GPT-6 Luna" },
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", onAccount: false },
      ],
      defaultModel: "gpt-6-luna",
      settingNotOnAccount: "gpt-6.2-sol",
    };
  });

  it("shows it dimmed with Not on your plan, and the box names the usable default", async () => {
    renderPicker({ vendor: "codex", lockedTo: "codex" });
    const box = await screen.findByRole("button", {
      name: /Codex, GPT-6 Luna/,
    });
    fireEvent.click(box);
    const off = await screen.findByRole("option", { name: /GPT-6\.2 Sol/ });
    expect(off.textContent).toContain("Not on your plan");
    expect(off.querySelector(".text-text-tertiary")?.textContent).toBe(
      "GPT-6.2 Sol",
    );
    const usable = screen.getByRole("option", { name: /GPT-6 Luna/ });
    expect(usable.querySelector(".text-text-primary")?.textContent).toBe(
      "GPT-6 Luna",
    );
    const options = screen.getAllByRole("option");
    expect(options[options.length - 1]).toBe(off);
  });
  it("refetches the catalog on open when an installed agent returned no models yet", async () => {
    const before = catalog.agents;
    try {
      catalog.agents = [
        ...before,
        {
          vendor: "antigravity",
          name: "Antigravity",
          installed: true,
          version: "1.6.4",
          defaultModel: null,
          models: [],
        },
      ];
      renderPicker({ vendor: "antigravity", lockedTo: "antigravity" });
      const trigger = await screen.findByRole("button", {
        name: /Antigravity, Default model/,
      });
      // Next catalog read succeeds with real models.
      catalog.agents = catalog.agents.map((entry) =>
        entry.vendor === "antigravity"
          ? {
              ...entry,
              models: [
                { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
              ],
            }
          : entry,
      );
      fireEvent.click(trigger);
      expect(
        await screen.findByRole("option", { name: /Gemini Neon \(High\)/ }),
      ).toBeTruthy();
    } finally {
      catalog.agents = before;
    }
  });
});

describe("versionNumber", () => {
  it("keeps only the number an agent prints", () => {
    expect(versionNumber("2.1.337 (Claude Code)")).toBe("2.1.337");
    expect(versionNumber("codex-cli 0.172.0")).toBe("0.172.0");
    expect(versionNumber("GitHub Copilot CLI 1.0.107.")).toBe("1.0.107");
    expect(versionNumber("2026.04.16-2d20146")).toBe("2026.04.16-2d20146");
  });
});
