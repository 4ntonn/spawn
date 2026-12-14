import { describe, expect, it } from "vitest";
import { modelOptionsSchema } from "../../src/features/models/modelCatalogue";

// A lone combining mark (Mn/Me with no base character) renders as
// nothing on its own, so an unavailable reason made only of such marks
// must read as the "Reason unavailable" display fallback, exactly like
// the blank-rendering-only reasons nonBlankReason already catches.
// Marks attached to a visible base stay verbatim.
const display = {
  model_selection_id: "openai/gpt-5",
  name: "GPT-5",
  output_modalities: ["text"],
  input_usd_per_million_tokens: "1.25",
  output_usd_per_million_tokens: "10.00",
  token_price_status: "known",
  has_conditional_pricing: false,
  additional_price_dimensions: [],
  additional_prices: [],
};

function parseReason(reason: string) {
  return modelOptionsSchema.parse({
    schema_version: "spawn.model-options.v1",
    snapshot_sha256: "a".repeat(64),
    observed_at: "2026-12-01T00:00:00Z",
    models: [
      {
        ...display,
        available: false,
        unavailable_reason: reason,
        coordinator_available: false,
        coordinator_unavailable_reason: reason,
        generation_routes: [],
      },
    ],
  }).models[0];
}

describe("unavailable reason fallback for lone combining marks", () => {
  it("falls back on a reason of only lone marks", () => {
    for (const loneOnly of ["\u0301", "\u0301\u0302", " \u20D0 ", "\u093C", "\u2800\u0301"]) {
      const model = parseReason(loneOnly);
      expect(model.unavailable_reason).toBe("Reason unavailable");
      expect(model.coordinator_unavailable_reason).toBe("Reason unavailable");
    }
  });

  it("keeps a reason whose marks attach to a visible base", () => {
    for (const reason of ["Cafe\u0301 quota exceeded", "provider quota exceeded"]) {
      const model = parseReason(reason);
      expect(model.unavailable_reason).toBe(reason);
      expect(model.coordinator_unavailable_reason).toBe(reason);
    }
  });
});
