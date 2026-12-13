import { describe, expect, it } from "vitest";
import {
  modelOptionsSchema,
  modelRecommendationSchema,
} from "../../src/features/models/modelCatalogue";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function makeOptions(recommendations: Record<string, unknown>) {
  return {
    schema_version: "spawn.model-options.v1" as const,
    snapshot_sha256: "a".repeat(64),
    observed_at: "2026-12-13T00:00:00.000Z",
    models: [{
      model_selection_id: "openai/gpt-5",
      name: "gpt-5",
      output_modalities: ["text"],
      input_usd_per_million_tokens: "1.0",
      output_usd_per_million_tokens: "2.0",
      token_price_status: "known" as const,
      has_conditional_pricing: false,
      additional_price_dimensions: [],
      additional_prices: [],
      available: true,
      unavailable_reason: null,
      generation_routes: [{ route_id: "route_a", pricing_version: "v1" }],
    }],
    recommendations,
  };
}

describe("model recommendation identifier visibility", () => {
  it("accepts visible recommended and alternative model ids", () => {
    expect(
      modelRecommendationSchema.safeParse({
        recommended_model_id: "openai/gpt-5",
        alternative_model_ids: ["anthropic/claude"],
      }).success,
    ).toBe(true);
    expect(
      modelRecommendationSchema.safeParse({
        recommended_model_id: null,
        alternative_model_ids: [],
      }).success,
    ).toBe(true);
  });

  it("rejects a blank-rendering recommended or alternative model id", () => {
    for (const blank of BLANK) {
      expect(
        modelRecommendationSchema.safeParse({
          recommended_model_id: blank,
          alternative_model_ids: [],
        }).success,
      ).toBe(false);
      expect(
        modelRecommendationSchema.safeParse({
          recommended_model_id: "openai/gpt-5",
          alternative_model_ids: [blank],
        }).success,
      ).toBe(false);
    }
  });

  it("rejects a blank-rendering recommendations key", () => {
    for (const blank of BLANK) {
      expect(
        modelOptionsSchema.safeParse(
          makeOptions({
            [blank]: {
              recommended_model_id: "openai/gpt-5",
              alternative_model_ids: [],
            },
          }),
        ).success,
      ).toBe(false);
    }
    expect(
      modelOptionsSchema.safeParse(
        makeOptions({
          default: {
            recommended_model_id: "openai/gpt-5",
            alternative_model_ids: [],
          },
        }),
      ).success,
    ).toBe(true);
  });

  it("keeps distinct padded recommendation keys as separate entries", () => {
    const parsed = modelOptionsSchema.safeParse(
      makeOptions({
        default: {
          recommended_model_id: "openai/gpt-5",
          alternative_model_ids: [],
        },
        " default ": {
          recommended_model_id: null,
          alternative_model_ids: [],
        },
      }),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(Object.keys(parsed.data.recommendations ?? {}).sort()).toEqual([
        " default ",
        "default",
      ]);
      expect(
        parsed.data.recommendations?.default.recommended_model_id,
      ).toBe("openai/gpt-5");
      expect(
        parsed.data.recommendations?.[" default "].recommended_model_id,
      ).toBeNull();
    }
  });
});
