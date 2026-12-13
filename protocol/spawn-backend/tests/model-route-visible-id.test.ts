import { describe, expect, it } from "vitest";
import { modelOptionsSchema } from "../../src/features/models/modelCatalogue";

function makeOptions(routeId: string, unavailableReason: string | null = null) {
  return {
    schema_version: "spawn.model-options.v1" as const,
    snapshot_sha256: "a".repeat(64),
    observed_at: "2026-12-12T00:00:00.000Z",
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
      available: unavailableReason === null,
      unavailable_reason: unavailableReason,
      generation_routes: [{ route_id: routeId, pricing_version: "v1" }],
    }],
  };
}

describe("modelOptionsSchema route visibility", () => {
  it("accepts a visible route_id", () => {
    expect(modelOptionsSchema.safeParse(makeOptions("route_a")).success).toBe(true);
  });
  it("rejects a route_id of only control or format characters", () => {
    for (const blank of ["\u0007", "\uFFF9", "\u{13430}"]) {
      expect(modelOptionsSchema.safeParse(makeOptions(blank)).success).toBe(false);
    }
  });
  it("falls back for a control-only unavailable_reason", () => {
    const parsed = modelOptionsSchema.safeParse(makeOptions("route_a", "\u0007"));
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.models[0]?.unavailable_reason).toBe("Reason unavailable");
  });
});
