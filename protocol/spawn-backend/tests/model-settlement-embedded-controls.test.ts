import { describe, expect, it } from "vitest";
import { modelSettlementSchema } from "../src/model-diagnostics";

const valid = {
  provider_model: "openai/gpt-5",
  input_tokens: 120,
  output_tokens: 40,
  settled_micro_usd: "80",
  pricing_version: "2026-12-01",
};

describe("modelSettlementSchema embedded control characters", () => {
  it("rejects a settlement identity carrying embedded control or format characters", () => {
    // The identity is stored and shown as the accounting label for the
    // settlement: an embedded BEL/newline, bidi override, line separator
    // or lone surrogate can spoof or split that label even though the
    // identity also contains visible text.
    for (const spoofed of [
      "gpt\u0007-5",
      "gpt\n-5",
      "gpt\u202e5",
      "gpt\u20285",
      "gpt\ud800-5",
    ]) {
      expect(
        modelSettlementSchema.safeParse({ ...valid, provider_model: spoofed })
          .success,
      ).toBe(false);
      expect(
        modelSettlementSchema.safeParse({ ...valid, pricing_version: spoofed })
          .success,
      ).toBe(false);
    }
  });

  it("still accepts visible script shaping inside an identity", () => {
    // ZWNJ inside a Persian/Arabic name is ordinary shaping, not a
    // direction override, and stays accepted as before.
    expect(
      modelSettlementSchema.safeParse({
        ...valid,
        provider_model: "vendor/\u06af\u0632\u0627\u0631\u0634\u200c\u0647\u0627",
      }).success,
    ).toBe(true);
    expect(modelSettlementSchema.safeParse(valid).success).toBe(true);
  });
});
