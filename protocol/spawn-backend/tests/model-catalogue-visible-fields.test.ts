import { describe, expect, it } from "vitest";
import { catalogueSchema } from "../../src/features/models/modelCatalogue";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function catalogue(model: Record<string, unknown> = {}) {
  return {
    schema_version: "spawn.model-catalogue.v1",
    fetched_at: "2026-12-01T00:00:00Z",
    source_catalogue_sha256: "a".repeat(64),
    total_count: 1,
    complete: true,
    links: { next: null },
    models: [
      {
        id: "openai/gpt-5",
        name: "OpenAI: GPT-5",
        canonical_slug: "openai/gpt-5-2026",
        context_length: 128000,
        architecture: {
          input_modalities: ["text"],
          output_modalities: ["text"],
          tokenizer: "o200k_base",
        },
        pricing: {},
        supported_parameters: ["temperature"],
        display: {
          model_selection_id: "openai/gpt-5",
          name: "GPT-5",
          output_modalities: ["text"],
          input_usd_per_million_tokens: "1.25",
          output_usd_per_million_tokens: "10.00",
          token_price_status: "known",
          has_conditional_pricing: false,
          additional_price_dimensions: [],
          additional_prices: [],
        },
        ...model,
      },
    ],
  };
}

describe("catalogue model visible fields", () => {
  it("accepts visible catalogue identity and architecture fields", () => {
    expect(catalogueSchema.safeParse(catalogue()).success).toBe(true);
  });

  it("refuses a blank-rendering canonical_slug, tokenizer, modality or supported parameter", () => {
    for (const blank of BLANK) {
      expect(
        catalogueSchema.safeParse(catalogue({ canonical_slug: blank })).success,
      ).toBe(false);
      expect(
        catalogueSchema.safeParse(
          catalogue({
            architecture: {
              input_modalities: ["text"],
              output_modalities: ["text"],
              tokenizer: blank,
            },
          }),
        ).success,
      ).toBe(false);
      expect(
        catalogueSchema.safeParse(
          catalogue({
            architecture: {
              input_modalities: [blank],
              output_modalities: ["text"],
              tokenizer: "o200k_base",
            },
          }),
        ).success,
      ).toBe(false);
      expect(
        catalogueSchema.safeParse(catalogue({ supported_parameters: [blank] }))
          .success,
      ).toBe(false);
    }
  });

  it("refuses a name whose projected display name renders as nothing", () => {
    const base = catalogue();
    const model = base.models[0]!;
    for (const name of ["\u200b", "OpenAI: \u200b", "OpenAI: \u2800"]) {
      const projected = name.replace(/^[^:]+:\s*/, "");
      expect(
        catalogueSchema.safeParse(
          catalogue({
            name,
            display: { ...model.display, name: projected },
          }),
        ).success,
      ).toBe(false);
    }
  });

  it("refuses duplicate input modalities and supported parameters", () => {
    expect(
      catalogueSchema.safeParse(
        catalogue({
          architecture: {
            input_modalities: ["text", "text"],
            output_modalities: ["text"],
            tokenizer: "o200k_base",
          },
        }),
      ).success,
    ).toBe(false);
    expect(
      catalogueSchema.safeParse(
        catalogue({ supported_parameters: ["temperature", "temperature"] }),
      ).success,
    ).toBe(false);
  });
});
