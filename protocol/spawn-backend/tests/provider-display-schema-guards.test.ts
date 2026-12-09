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
  it("rejects whitespace-only model_selection_id and empty or blank price dimensions", () => {
    expect(
      providerDisplaySchema.safeParse({
        ...baseDisplay(),
        model_selection_id: "   ",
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

  it("rejects blank-rendering model_selection_id and dimensions, and keeps names readable", () => {
    // U+200C/U+200D are not whitespace, and neither are U+2800 (Braille
    // blank), U+3164 (Hangul filler), U+115F (Hangul choseong filler),
    // U+FE0F (variation selector) or U+200B (zero-width space): a value of
    // only such characters renders as nothing. An id or dimension made of
    // them is unusable, so it is refused — the same hole the release-label
    // fix #1076 closed for labels, extended here to blank/filler chars.
    for (const blankOnly of [
      "\u200C\u200D",
      " \u200C \u200D ",
      "\u2800",
      "\u200B",
      "\u3164\u115F\uFE0F",
      // Default_Ignorable members the old hand-kept set missed (#1078):
      "\u200E",
      "\u00AD",
      "\u034F",
      // Blank filler outside the property, same gap as #1113:
      "\u11FF",
    ]) {
      expect(
        providerDisplaySchema.safeParse({ ...baseDisplay(), model_selection_id: blankOnly })
          .success,
      ).toBe(false);
      expect(
        providerDisplaySchema.safeParse({
          ...baseDisplay(),
          additional_price_dimensions: [blankOnly],
          additional_prices: [
            {
              dimension: blankOnly,
              unit: null,
              usd_per_unit: null,
              status: "price_unavailable" as const,
            },
          ],
        }).success,
      ).toBe(false);
    }
    // A display name is different: rejecting it would reject the whole
    // catalogue (and the model-options list) for one bad label, so a
    // blank-rendering name parses here and renders as the
    // "Model name unavailable" fallback (see friendlyModelName).
    for (const blankOnly of ["\u200C\u200D", " \u200C \u200D ", "\u2800", "   "]) {
      expect(
        providerDisplaySchema.safeParse({ ...baseDisplay(), name: blankOnly }).success,
      ).toBe(true);
    }
    // ZWNJ inside visible Persian text is script shaping, not blankness.
    expect(
      providerDisplaySchema.safeParse({ ...baseDisplay(), name: "گزارش پژوهش‌گران" }).success,
    ).toBe(true);
    expect(
      providerDisplaySchema.safeParse({ ...baseDisplay(), model_selection_id: "vendor/گزارش" })
        .success,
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
