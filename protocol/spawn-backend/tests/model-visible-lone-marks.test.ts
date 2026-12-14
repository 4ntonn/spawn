import { describe, expect, it } from "vitest";
import { modelOptionsSchema } from "../../src/features/models/modelCatalogue";
import { providerDisplaySchema } from "../../src/features/models/providerDisplaySchema";

// Mn/Me combining marks with no base character render as nothing of
// their own, are not Default_Ignorable and survive trim(), so a
// model_selection_id / route_id / pricing_version of only lone marks
// passed the visible-content checks while naming no model or route,
// and a lone-mark unavailable_reason was kept instead of falling back.
const LONE_MARKS = ["\u0301", "\u20d0", "\u0301\u20d0", " \u0301 ", "\u2800\u0301"];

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
    additional_prices: [],
  };
}

function baseOptions() {
  return {
    schema_version: "spawn.model-options.v1" as const,
    snapshot_sha256: "b".repeat(64),
    observed_at: "2026-12-01T00:00:00Z",
    models: [
      {
        ...baseDisplay(),
        available: false,
        unavailable_reason: "PROVIDER_OFFLINE" as string | null,
        generation_routes: [{ route_id: "route-1", pricing_version: "v1" }],
      },
    ],
  };
}

describe("model visible text of only lone combining marks", () => {
  it("rejects a lone-mark model_selection_id, route_id and pricing_version", () => {
    for (const blank of LONE_MARKS) {
      expect(
        providerDisplaySchema.safeParse({
          ...baseDisplay(),
          model_selection_id: blank,
        }).success,
        `model_selection_id ${JSON.stringify(blank)}`,
      ).toBe(false);

      const routeOptions = baseOptions();
      routeOptions.models[0]!.generation_routes = [
        { route_id: blank, pricing_version: "v1" },
      ];
      expect(
        modelOptionsSchema.safeParse(routeOptions).success,
        `route_id ${JSON.stringify(blank)}`,
      ).toBe(false);

      const pricingOptions = baseOptions();
      pricingOptions.models[0]!.generation_routes = [
        { route_id: "route-1", pricing_version: blank },
      ];
      expect(
        modelOptionsSchema.safeParse(pricingOptions).success,
        `pricing_version ${JSON.stringify(blank)}`,
      ).toBe(false);
    }
  });

  it("rejects lone-mark recommendation ids", () => {
    for (const blank of LONE_MARKS) {
      const byId = {
        ...baseOptions(),
        recommendations: {
          default: { recommended_model_id: blank, alternative_model_ids: [] },
        },
      };
      expect(
        modelOptionsSchema.safeParse(byId).success,
        `recommended_model_id ${JSON.stringify(blank)}`,
      ).toBe(false);

    }
  });

  it("falls back for a lone-mark unavailable_reason", () => {
    for (const blank of LONE_MARKS) {
      const options = baseOptions();
      options.models[0]!.unavailable_reason = blank;
      const parsed = modelOptionsSchema.safeParse(options);
      expect(parsed.success, JSON.stringify(blank)).toBe(true);
      if (parsed.success)
        expect(parsed.data.models[0]!.unavailable_reason).toBe(
          "Reason unavailable",
        );
    }
  });

  it("still accepts marks on a visible base, stored unchanged", () => {
    const parsed = providerDisplaySchema.safeParse({
      ...baseDisplay(),
      model_selection_id: "vendor/cafe\u0301-v1",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.model_selection_id).toBe("vendor/cafe\u0301-v1");

    // Spacing marks (Mc, e.g. U+093E) render visibly and are not stripped.
    expect(
      providerDisplaySchema.safeParse({
        ...baseDisplay(),
        model_selection_id: "\u093e",
      }).success,
    ).toBe(true);
  });
});
