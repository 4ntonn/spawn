import { describe, expect, it } from "vitest";
import { modelOptionsSchema } from "../../src/features/models/modelCatalogue";

const display = {
  model_selection_id: "openai/gpt-5",
  name: "GPT-5",
  output_modalities: ["text"],
  input_usd_per_million_tokens: "1.25",
  output_usd_per_million_tokens: "10.00",
  token_price_status: "known" as const,
  has_conditional_pricing: false,
  additional_price_dimensions: [],
  additional_prices: [],
};

function parseModel(model: Record<string, unknown>) {
  return modelOptionsSchema.safeParse({
    schema_version: "spawn.model-options.v1",
    snapshot_sha256: "a".repeat(64),
    observed_at: "2026-12-01T00:00:00Z",
    models: [model],
  });
}

const baseModel = {
  ...display,
  available: true,
  unavailable_reason: null,
  generation_routes: [],
};

describe("modelOptions coordinator availability/reason pairing", () => {
  it("accepts the pair absent, available with no reason, and unavailable with a reason", () => {
    expect(parseModel(baseModel).success).toBe(true);
    expect(
      parseModel({
        ...baseModel,
        coordinator_available: true,
        coordinator_unavailable_reason: null,
      }).success,
    ).toBe(true);
    expect(
      parseModel({
        ...baseModel,
        coordinator_available: false,
        coordinator_unavailable_reason: "Coordinator disabled",
      }).success,
    ).toBe(true);
  });

  it("rejects a coordinator_unavailable_reason with no coordinator_available flag", () => {
    const parsed = parseModel({
      ...baseModel,
      coordinator_unavailable_reason: "Coordinator disabled",
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["models", 0, "coordinator_unavailable_reason"],
          }),
        ]),
      );
    }
  });
});
