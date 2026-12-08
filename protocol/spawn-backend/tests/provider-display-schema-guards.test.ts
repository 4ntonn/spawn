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

describe("providerDisplaySchema string, modality, and path invariants", () => {
  it("rejects whitespace-only model_selection_id, name, and empty or blank price dimensions", () => {
    expect(
      providerDisplaySchema.safeParse({
        ...baseDisplay(),
        model_selection_id: "   ",
      }).success,
    ).toBe(false);

    expect(
      providerDisplaySchema.safeParse({
        ...baseDisplay(),
        name: " \t ",
      }).success,
    ).toBe(false);

    for (const badDim of ["", "   "]) {
      expect(
        providerDisplaySchema.safeParse({
          ...baseDisplay(),
          additional_price_dimensions: [badDim],
          additional_prices: [
            {
              dimension: badDim,
              unit: null,
              usd_per_unit: null,
              status: "price_unavailable" as const,
            },
          ],
        }).success,
      ).toBe(false);
    }
  });

  it("rejects joiner-only model_selection_id and name, and keeps Persian shaping", () => {
    // U+200C/U+200D are not whitespace, so trim() alone lets a value of only
    // joiners through as a display name that renders blank — the same hole
    // fixed for release labels in #1069/#1076.
    for (const joinerOnly of ["\u200C\u200D", " \u200C \u200D "]) {
      expect(
        providerDisplaySchema.safeParse({ ...baseDisplay(), name: joinerOnly }).success,
      ).toBe(false);
      expect(
        providerDisplaySchema.safeParse({ ...baseDisplay(), model_selection_id: joinerOnly })
          .success,
      ).toBe(false);
    }
    // ZWNJ inside visible Persian text is script shaping, not blankness.
    expect(
      providerDisplaySchema.safeParse({ ...baseDisplay(), name: "گزارش پژوهش‌گران" }).success,
    ).toBe(true);
  });

  it("preserves empty output_modalities compatibility while rejecting blank dimensions", () => {
    expect(
      providerDisplaySchema.safeParse({
        ...baseDisplay(),
        output_modalities: [""],
      }).success,
    ).toBe(true);
  });

  it("reports explicit issue paths for token price, dimension, and unit mismatches", () => {
    const badStatus = providerDisplaySchema.safeParse({
      ...baseDisplay(),
      output_usd_per_million_tokens: null,
      token_price_status: "known",
    });
    expect(badStatus.success).toBe(false);
    if (!badStatus.success) {
      expect(badStatus.error.issues.some((i) => i.path[0] === "token_price_status")).toBe(true);
    }

    const badDims = providerDisplaySchema.safeParse({
      ...baseDisplay(),
      additional_price_dimensions: ["request"],
      additional_prices: [],
    });
    expect(badDims.success).toBe(false);
    if (!badDims.success) {
      expect(
        badDims.error.issues.some((i) => i.path[0] === "additional_price_dimensions"),
      ).toBe(true);
    }

    const badUnit = providerDisplaySchema.safeParse({
      ...baseDisplay(),
      additional_price_dimensions: ["request"],
      additional_prices: [
        {
          dimension: "request",
          unit: "wrong",
          usd_per_unit: "0.01",
          status: "known",
        },
      ],
    });
    expect(badUnit.success).toBe(false);
    if (!badUnit.success) {
      expect(
        badUnit.error.issues.some(
          (i) => i.path[0] === "additional_prices" && i.path[1] === 0,
        ),
      ).toBe(true);
    }
  });
});
