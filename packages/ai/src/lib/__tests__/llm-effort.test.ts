/**
 * `effort` on a structured call: it reaches Anthropic as `providerOptions`, and
 * it never displaces OpenAI's prompt-cache routing key.
 *
 * Only the provider SDK is faked, as in `llm-pii-chokepoint.test.ts`, so what
 * is asserted is the argument the SDK actually received.
 */
import { jest } from "@jest/globals";

interface GenerateArgs {
  providerOptions?: Record<string, Record<string, unknown>>;
}

const generateText = jest.fn<(args: GenerateArgs) => Promise<unknown>>();
let provider: "anthropic" | "openai" = "anthropic";

jest.mock("ai", () => ({
  generateText: (args: GenerateArgs) => generateText(args),
  streamText: jest.fn(),
  Output: { object: (spec: unknown) => spec },
}));

jest.mock("../provider-registry.js", () => ({
  getModel: () => ({ id: "test-model" }),
  getModelByName: () => ({ id: "test-model" }),
  resolveModelSelection: () => ({ provider, model: "test-model" }),
}));

import { z } from "zod";

import type { MeterContext } from "../meter-hooks.js";
import { generateStructuredObject } from "../llm.js";
import { attestNoThirdPartyText } from "../pii-posture.js";

const Schema = z.object({ label: z.string() });
const PII = attestNoThirdPartyText(
  "test: a fixed string with no third-party text",
);
const METER: MeterContext = {
  workspaceId: "ws_1",
  userId: "u_1",
  feature: "connector_distill",
};

function sentOptions(): GenerateArgs["providerOptions"] {
  expect(generateText).toHaveBeenCalledTimes(1);
  return generateText.mock.calls[0]![0].providerOptions;
}

beforeEach(() => {
  generateText.mockReset();
  generateText.mockResolvedValue({
    text: "",
    output: { label: "REAL" },
    totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
});

describe("generateStructuredObject effort", () => {
  it("sends effort to Anthropic", async () => {
    provider = "anthropic";
    await generateStructuredObject({
      prompt: "x",
      schema: Schema,
      pii: PII,
      effort: "low",
    });
    expect(sentOptions()).toEqual({
      anthropic: {
        effort: "low",
        thinking: { type: "adaptive" },
        structuredOutputMode: "outputFormat",
      },
    });
  });

  it("sends nothing to Anthropic when effort is not set", async () => {
    provider = "anthropic";
    await generateStructuredObject({ prompt: "x", schema: Schema, pii: PII });
    expect(sentOptions()).toBeUndefined();
  });

  it("keeps the OpenAI routing key and drops effort for OpenAI", async () => {
    provider = "openai";
    await generateStructuredObject({
      prompt: "x",
      schema: Schema,
      pii: PII,
      effort: "low",
      meter: METER,
    });
    const options = sentOptions();
    expect(options?.openai?.promptCacheKey).toEqual(expect.any(String));
    expect(options?.anthropic).toBeUndefined();
  });
});
