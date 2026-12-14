import { describe, expect, it } from "vitest";
import { modelSettlementSchema } from "../src/model-diagnostics";

const valid = {
  provider_model: "openai/gpt-5",
  input_tokens: 120,
  output_tokens: 40,
  settled_micro_usd: "80",
  pricing_version: "2026-12-01",
};

describe("modelSettlementSchema identity visibility", () => {
  it("accepts visible provider_model and pricing_version", () => {
    expect(modelSettlementSchema.safeParse(valid).success).toBe(true);
  });
  it("rejects a settlement identity of only control or format characters", () => {
    for (const blank of ["\u0007", "\uFFF9", "\u{13430}", "\u1160", "\u3164", "\uFFA0"]) {
      expect(modelSettlementSchema.safeParse({ ...valid, provider_model: blank }).success).toBe(false);
      expect(modelSettlementSchema.safeParse({ ...valid, pricing_version: blank }).success).toBe(false);
    }
  });
});
