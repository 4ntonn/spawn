import { describe, expect, it } from "vitest";
import { model } from "../../src/api/schemas";

function makeModel(input: string | null, output: string | null) {
  return {
    route_id: "route-1",
    provider: "openrouter",
    model: "test-model",
    purpose: "generation" as const,
    enabled: true,
    input_token_limit: 8192,
    output_token_limit: 4096,
    pricing_version: "v1",
    available: true,
    unavailable_reason: null,
    input_micro_usd_per_token: input,
    output_micro_usd_per_token: output,
  };
}

describe("model token price pair", () => {
  it("accepts both prices present and both absent", () => {
    expect(model.safeParse(makeModel("1", "2")).success).toBe(true);
    expect(model.safeParse(makeModel(null, null)).success).toBe(true);
  });

  it("refuses exactly one token price", () => {
    expect(model.safeParse(makeModel("1", null)).success).toBe(false);
    expect(model.safeParse(makeModel(null, "2")).success).toBe(false);
  });
});
