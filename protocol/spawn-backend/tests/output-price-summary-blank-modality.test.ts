import { describe, expect, it } from "vitest";
import {
  outputPriceSummary,
  type CatalogueModel,
} from "../../src/features/models/modelCatalogue";

function makeModel(outputModalities: string[]): CatalogueModel {
  return {
    id: "provider/test-model",
    name: "Test Model",
    context_length: 8192,
    pricing: { prompt: "0.000001", completion: "0.000002" },
    architecture: {
      input_modalities: ["text"],
      output_modalities: outputModalities,
    },
    supported_parameters: [],
    display: {
      name: "Test Model",
      input_usd_per_million_tokens: "1.00",
      output_usd_per_million_tokens: "2.00",
      token_price_status: "known",
      additional_prices: [
        {
          dimension: "image_output",
          status: "known",
          usd_per_unit: "0.04",
          unit: "image",
        },
      ],
      output_modalities: outputModalities,
    },
  } as unknown as CatalogueModel;
}

describe("outputPriceSummary blank-rendering modalities", () => {
  it("drops modalities that render as nothing instead of labelling them ' output'", () => {
    for (const blankOnly of ["\u200b", "\u200c\u200d", "\u2800", "\u0085"]) {
      expect(outputPriceSummary(makeModel([blankOnly, "text"]))).toEqual([
        { label: "Token output base / 1M", price: "$2.00", unit: null },
      ]);
    }
  });

  it("still summarises visible media modalities", () => {
    expect(outputPriceSummary(makeModel(["image", "text"]))).toEqual([
      { label: "Image output", price: "$0.04", unit: "image" },
      { label: "Token output base / 1M", price: "$2.00", unit: null },
    ]);
  });
});
