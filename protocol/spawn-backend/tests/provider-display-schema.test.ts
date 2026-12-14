import { describe, expect, it } from "vitest";
import { providerDisplaySchema } from "../../src/features/models/providerDisplaySchema";

function makeDisplay(
  additionalPrices: Array<{
    dimension: string;
    unit: string | null;
    usd_per_unit: string | null;
    status: "known" | "price_unavailable" | "unit_unavailable";
  }>,
) {
  return {
    model_selection_id: "vendor/model-v1",
    name: "Model v1",
    output_modalities: ["text"],
    input_usd_per_million_tokens: "1.00",
    output_usd_per_million_tokens: "2.00",
    token_price_status: "known" as const,
    has_conditional_pricing: false,
    additional_price_dimensions: additionalPrices.map((p) => p.dimension),
    additional_prices: additionalPrices,
  };
}

describe("providerDisplaySchema additional_prices unit invariants", () => {
  it("accepts valid known, unit_unavailable, and price_unavailable entries", () => {
    const valid = makeDisplay([
      {
        dimension: "request",
        unit: "request",
        usd_per_unit: "0.01",
        status: "known",
      },
      {
        dimension: "image",
        unit: "input_image",
        usd_per_unit: null,
        status: "price_unavailable",
      },
      {
        dimension: "web_search",
        unit: null,
        usd_per_unit: null,
        status: "price_unavailable",
      },
      {
        dimension: "video_output",
        unit: null,
        usd_per_unit: null,
        status: "price_unavailable",
      },
      {
        dimension: "audio_output",
        unit: null,
        usd_per_unit: "0.05",
        status: "unit_unavailable",
      },
    ]);
    expect(providerDisplaySchema.safeParse(valid).success).toBe(true);
  });

  it("rejects invented or mismatched units on price_unavailable entries", () => {
    const mismatchedKnownDim = makeDisplay([
      {
        dimension: "request",
        unit: "invented_unit",
        usd_per_unit: null,
        status: "price_unavailable",
      },
    ]);
    expect(providerDisplaySchema.safeParse(mismatchedKnownDim).success).toBe(
      false,
    );

    const unknownDimWithUnit = makeDisplay([
      {
        dimension: "video_output",
        unit: "per_second",
        usd_per_unit: null,
        status: "price_unavailable",
      },
    ]);
    expect(providerDisplaySchema.safeParse(unknownDimWithUnit).success).toBe(
      false,
    );
  });

  it("rejects prototype-named dimensions cleanly", () => {
    for (const dimension of ["constructor", "toString", "__proto__"]) {
      const candidate = makeDisplay([
        {
          dimension,
          unit: "request",
          usd_per_unit: null,
          status: "price_unavailable",
        },
      ]);
      expect(providerDisplaySchema.safeParse(candidate).success).toBe(false);
    }
  });

  it("rejects a blank-rendering name and blank or duplicate output modalities", () => {
    const valid = makeDisplay([]);
    expect(providerDisplaySchema.safeParse(valid).success).toBe(true);
    for (const name of ["", "   ", "\u200b", "\u2800", "\u0301"]) {
      expect(
        providerDisplaySchema.safeParse({ ...valid, name }).success,
      ).toBe(false);
    }
    for (const output_modalities of [
      ["text", "text"],
      ["text", "\u200b"],
      [""],
    ]) {
      expect(
        providerDisplaySchema.safeParse({ ...valid, output_modalities })
          .success,
      ).toBe(false);
    }
    expect(
      providerDisplaySchema.safeParse({
        ...valid,
        output_modalities: ["text", "image"],
      }).success,
    ).toBe(true);
  });

  it("rejects unit_unavailable for canonical dimensions with a known unit", () => {
    const knownDimUnavailable = makeDisplay([
      {
        dimension: "request",
        unit: null,
        usd_per_unit: "0.01",
        status: "unit_unavailable",
      },
    ]);
    expect(providerDisplaySchema.safeParse(knownDimUnavailable).success).toBe(
      false,
    );
  });
});
