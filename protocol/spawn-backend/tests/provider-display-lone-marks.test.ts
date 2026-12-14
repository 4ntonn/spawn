import { describe, expect, it } from "vitest";
import { providerDisplaySchema } from "../../src/features/models/providerDisplaySchema";

function baseDisplay() {
  return {
    model_selection_id: "vendor/model-v1",
    name: "Model v1",
    output_modalities: ["text"],
    input_usd_per_million_tokens: "1.00",
    output_usd_per_million_tokens: "2.00",
    token_price_status: "known" as const,
    has_conditional_pricing: false,
    additional_price_dimensions: [] as string[],
    additional_prices: [] as Array<{
      dimension: string;
      unit: string | null;
      usd_per_unit: string | null;
      status: "known" | "price_unavailable" | "unit_unavailable";
    }>,
  };
}

describe("provider display lone combining marks", () => {
  it("rejects a model_selection_id of only lone Mn/Me marks", () => {
    for (const blankOnly of ["\u0301", "\u20dd", "\u0301\u20dd", " \u0301 "]) {
      expect(
        providerDisplaySchema.safeParse({
          ...baseDisplay(),
          model_selection_id: blankOnly,
        }).success,
      ).toBe(false);
    }
  });

  it("still accepts visible text carrying combining marks", () => {
    expect(
      providerDisplaySchema.safeParse({
        ...baseDisplay(),
        model_selection_id: "vendor/re\u0301sume\u0301-v1",
      }).success,
    ).toBe(true);
  });
});
