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

describe("outputPriceSummary invisible-filler modalities", () => {
  it("strips blank-rendering characters attached to a modality, like executionRoute", () => {
    // "image\u200b" renders as "image": it must find the image_output
    // price instead of labelling a second, unverified media output, and
    // "text\u3164" must still count as the token output.
    expect(
      outputPriceSummary(makeModel(["image", "image\u200b", "text\u3164"])),
    ).toEqual([
      { label: "Image output", price: "$0.04", unit: "image" },
      { label: "Token output base / 1M", price: "$2.00", unit: null },
    ]);
  });
});
