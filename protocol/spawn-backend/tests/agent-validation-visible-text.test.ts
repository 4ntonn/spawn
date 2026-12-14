import { describe, expect, it } from "vitest";
import { validateAgent } from "../../src/features/agents/validation";

const model = {
  route_id: "route-1",
  provider: "vendor",
  model: "model-v1",
  purpose: "generation",
  enabled: true,
  input_token_limit: 1000,
  output_token_limit: 1000,
  pricing_version: "2026-12-01",
  input_micro_usd_per_token: "1",
  output_micro_usd_per_token: "2",
} as never;

const input = {
  name: "Helper",
  model_route_id: "route-1",
  system_instructions: "Answer carefully.",
  backstory: "",
  visibility: "private",
} as never;

describe("validateAgent visible text", () => {
  it("accepts an ordinary name and instructions", () => {
    expect(validateAgent(input, [model])).toEqual({});
  });

  it("refuses a name that renders as nothing", () => {
    for (const name of ["", "   ", "\u200b", "\u2800", "\u0301", "\u115f"]) {
      expect(
        validateAgent({ ...(input as object), name } as never, [model]).name,
      ).toBe("Name is required");
    }
  });

  it("refuses instructions that render as nothing", () => {
    for (const system_instructions of ["", "   ", "\u200b", "\u2800\u0085"]) {
      expect(
        validateAgent(
          { ...(input as object), system_instructions } as never,
          [model],
        ).system_instructions,
      ).toBe("Instructions are required");
    }
  });

  it("keeps visible script shaping inside a name and instructions", () => {
    expect(
      validateAgent(
        {
          ...(input as object),
          name: "Hel\u200cper",
          system_instructions: "Answer\u200d carefully.",
        } as never,
        [model],
      ),
    ).toEqual({});
  });
});
