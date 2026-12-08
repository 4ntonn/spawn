import { describe, expect, it } from "vitest";
import {
  basePrice,
  catalogueSchema,
  executionRoute,
  modelAvailability,
  outputPriceSummary,
  type CatalogueModel,
} from "../../src/features/models/modelCatalogue";
import type { ModelRoute } from "../../src/api/types";

function makeModel(overrides: Partial<CatalogueModel> = {}): CatalogueModel {
  return {
    id: "openai/gpt-5",
    name: "OpenAI: GPT-5",
    context_length: 128000,
    architecture: {
      input_modalities: ["text"],
      output_modalities: ["text"],
    },
    pricing: {},
    supported_parameters: [],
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
    ...overrides,
  };
}

function makeRoute(overrides: Partial<ModelRoute> = {}): ModelRoute {
  return {
    route_id: "route_1",
    provider: "openrouter",
    model: "openai/gpt-5",
    purpose: "generation",
    enabled: true,
    configured: true,
    available: true,
    input_token_limit: 128000,
    output_token_limit: 16384,
    pricing_version: "v1",
    input_micro_usd_per_token: "1.25",
    output_micro_usd_per_token: "10.00",
    supported_output_schema: "spawn_action_v1",
    ...overrides,
  };
}

describe("modelCatalogue executionRoute and outputPriceSummary", () => {
  it("matches an enabled route when numeric input and output rates agree", () => {
    const model = makeModel();
    const route = makeRoute({
      input_micro_usd_per_token: "1.250",
      output_micro_usd_per_token: "10",
    });
    expect(executionRoute(model, [route])).toBe(route);
    expect(modelAvailability(model, [route])).toBe("Configured in SPAWN");
  });

  it("matches an enabled route when modalities carry mixed case", () => {
    const model = makeModel({
      architecture: {
        input_modalities: ["Text"],
        output_modalities: ["Text"],
      },
      display: {
        ...makeModel().display,
        output_modalities: ["Text"],
      },
    });
    const route = makeRoute();
    expect(executionRoute(model, [route])).toBe(route);
    expect(modelAvailability(model, [route])).toBe("Configured in SPAWN");

    const imageOnly = makeModel({
      architecture: {
        input_modalities: ["text"],
        output_modalities: ["Image"],
      },
      display: {
        ...makeModel().display,
        output_modalities: ["Image"],
      },
    });
    expect(executionRoute(imageOnly, [route])).toBeNull();
    expect(modelAvailability(imageOnly, [route])).toBe("Not enabled");
  });

  it("matches an enabled route when modalities carry surrounding whitespace", () => {
    // outputPriceSummary already trims modalities, so a " text " model shows
    // its token base price; executionRoute must agree instead of reporting
    // the same model as Not enabled.
    const model = makeModel({
      architecture: {
        input_modalities: [" text "],
        output_modalities: [" text "],
      },
      display: {
        ...makeModel().display,
        output_modalities: [" text "],
      },
    });
    const route = makeRoute();
    expect(outputPriceSummary(model)).toEqual([
      { label: "Token output base / 1M", price: "$10.00", unit: null },
    ]);
    expect(executionRoute(model, [route])).toBe(route);
    expect(modelAvailability(model, [route])).toBe("Configured in SPAWN");
  });

  it("does not match routes when both sides format to Variable or Unavailable sentinels", () => {
    const variableModel = makeModel({
      display: {
        ...makeModel().display,
        input_usd_per_million_tokens: "-1",
        output_usd_per_million_tokens: "-1",
      },
    });
    const variableRoute = makeRoute({
      input_micro_usd_per_token: "-1",
      output_micro_usd_per_token: "-1",
    });
    expect(basePrice("-1")).toBe("Variable");
    expect(executionRoute(variableModel, [variableRoute])).toBeNull();
    expect(modelAvailability(variableModel, [variableRoute])).toBe("Not enabled");

    const invalidModel = makeModel({
      display: {
        ...makeModel().display,
        input_usd_per_million_tokens: "invalid",
        output_usd_per_million_tokens: "invalid",
      },
    });
    const invalidRoute = makeRoute({
      input_micro_usd_per_token: "",
      output_micro_usd_per_token: "NaN",
    });
    expect(basePrice("invalid")).toBe("Unavailable");
    expect(executionRoute(invalidModel, [invalidRoute])).toBeNull();
    expect(modelAvailability(invalidModel, [invalidRoute])).toBe("Not enabled");
  });

  it("does not throw TypeError in outputPriceSummary on empty output_modalities entries", () => {
    const parsed = catalogueSchema.parse({
      schema_version: "spawn.model-catalogue.v1",
      fetched_at: "2026-12-01T00:00:00Z",
      source_catalogue_sha256: "a".repeat(64),
      total_count: 1,
      complete: true,
      links: { next: null },
      models: [
        makeModel({
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["", "image", "text"],
          },
          display: {
            ...makeModel().display,
            output_modalities: ["", "image", "text"],
          },
        }),
      ],
    });
    expect(() => outputPriceSummary(parsed.models[0])).not.toThrow();
    expect(outputPriceSummary(parsed.models[0])).toEqual([
      { label: "Image output", price: "Price not verified", unit: null },
      { label: "Token output base / 1M", price: "$10.00", unit: null },
    ]);
  });
});

describe("modelCatalogue authorization, deduplication, and options guards", () => {
  it("refuses unauthorized or blank-pricing-version routes in executionRoute", () => {
    const model = makeModel();
    const unauthorized = makeRoute({ authorized: false });
    expect(executionRoute(model, [unauthorized])).toBeNull();
    expect(modelAvailability(model, [unauthorized])).toBe("Not enabled");

    const blankPricing = makeRoute({ pricing_version: "   " });
    expect(executionRoute(model, [blankPricing])).toBeNull();
  });

  it("deduplicates trimmed media output modalities and handles trimmed text in outputPriceSummary", () => {
    const model = makeModel({
      architecture: {
        input_modalities: ["text"],
        output_modalities: [" image ", "image", " text "],
      },
      display: {
        ...makeModel().display,
        output_modalities: [" image ", "image", " text "],
      },
    });
    expect(outputPriceSummary(model)).toEqual([
      { label: "Image output", price: "Price not verified", unit: null },
      { label: "Token output base / 1M", price: "$10.00", unit: null },
    ]);
  });

  it("rejects negative or non-integer context_length while allowing 0 for media models, and rejects duplicate recommendations/options", async () => {
    const { modelOptionsSchema, modelRecommendationSchema } = await import(
      "../../src/features/models/modelCatalogue"
    );
    const baseCatalogue = {
      schema_version: "spawn.model-catalogue.v1" as const,
      fetched_at: "2026-12-01T00:00:00Z",
      source_catalogue_sha256: "a".repeat(64),
      total_count: 1,
      complete: true as const,
      links: { next: null },
    };
    expect(
      catalogueSchema.safeParse({
        ...baseCatalogue,
        models: [makeModel({ context_length: -1 })],
      }).success,
    ).toBe(false);
    expect(
      catalogueSchema.safeParse({
        ...baseCatalogue,
        models: [makeModel({ context_length: 1.5 })],
      }).success,
    ).toBe(false);
    expect(
      catalogueSchema.safeParse({
        ...baseCatalogue,
        models: [makeModel({ context_length: 0 })],
      }).success,
    ).toBe(true);

    expect(
      modelRecommendationSchema.safeParse({
        recommended_model_id: "openai/gpt-5",
        alternative_model_ids: ["openai/gpt-5"],
      }).success,
    ).toBe(false);
    expect(
      modelRecommendationSchema.safeParse({
        recommended_model_id: "openai/gpt-5",
        alternative_model_ids: ["anthropic/claude", "anthropic/claude"],
      }).success,
    ).toBe(false);

    const baseDisplay = makeModel().display;
    expect(
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [
          {
            ...baseDisplay,
            available: true,
            unavailable_reason: null,
            generation_routes: [
              { route_id: "r1", pricing_version: "v1" },
              { route_id: "r1", pricing_version: "v1" },
            ],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [
          { ...baseDisplay, available: true, unavailable_reason: null, generation_routes: [] },
          { ...baseDisplay, available: true, unavailable_reason: null, generation_routes: [] },
        ],
      }).success,
    ).toBe(false);

    expect(
      modelRecommendationSchema.safeParse({
        recommended_model_id: "   ",
        alternative_model_ids: [],
      }).success,
    ).toBe(false);
    expect(
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [
          {
            ...baseDisplay,
            available: true,
            unavailable_reason: "disabled",
          generation_routes: [],
        },
      ],
    }).success,
    ).toBe(false);
    // The coordinator pair mirrors available/unavailable_reason, and the
    // snapshot identity fields carry the same shapes as the catalogue's.
    for (const overrides of [
      { snapshot_sha256: "not-a-hash" },
      { observed_at: "yesterday" },
    ]) {
      expect(
        modelOptionsSchema.safeParse({
          schema_version: "spawn.model-options.v1",
          snapshot_sha256: "a".repeat(64),
          observed_at: "2026-12-01T00:00:00Z",
          models: [
            {
              ...baseDisplay,
              available: true,
              unavailable_reason: null,
              generation_routes: [],
            },
          ],
          ...overrides,
        }).success,
      ).toBe(false);
    }
    expect(
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [
          {
            ...baseDisplay,
            available: true,
            unavailable_reason: null,
            coordinator_available: true,
            coordinator_unavailable_reason: "disabled",
            generation_routes: [],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [
          {
            ...baseDisplay,
            available: true,
            unavailable_reason: null,
            generation_routes: [{ route_id: "", pricing_version: "v1" }],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [
          {
            ...baseDisplay,
            available: true,
            unavailable_reason: null,
            generation_routes: [],
          },
        ],
        recommendations: {
          default: {
            recommended_model_id: "nonexistent/model",
            alternative_model_ids: [],
          },
        },
      }).success,
    ).toBe(false);
  });

  it("rejects an unavailable model or coordinator with no reason, and accepts one with a reason", async () => {
    const { modelOptionsSchema } = await import(
      "../../src/features/models/modelCatalogue"
    );
    const baseDisplay = makeModel().display;
    const parseOptions = (model: Record<string, unknown>) =>
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [model],
      }).success;
    // An unavailable model with no reason is the same contradiction as an
    // available model with a reason, only the other direction: the snapshot
    // claims the model is down but says nothing about why.
    expect(
      parseOptions({
        ...baseDisplay,
        available: false,
        unavailable_reason: null,
        generation_routes: [],
      }),
    ).toBe(false);
    expect(
      parseOptions({
        ...baseDisplay,
        available: false,
        unavailable_reason: "disabled",
        generation_routes: [],
      }),
    ).toBe(true);
    // The coordinator pair mirrors available/unavailable_reason.
    expect(
      parseOptions({
        ...baseDisplay,
        available: true,
        unavailable_reason: null,
        coordinator_available: false,
        coordinator_unavailable_reason: null,
        generation_routes: [],
      }),
    ).toBe(false);
    expect(
      parseOptions({
        ...baseDisplay,
        available: true,
        unavailable_reason: null,
        coordinator_available: false,
        coordinator_unavailable_reason: "disabled",
        generation_routes: [],
      }),
    ).toBe(true);
    // A whitespace-only reason explains nothing, exactly like null.
    expect(
      parseOptions({
        ...baseDisplay,
        available: false,
        unavailable_reason: "   ",
        generation_routes: [],
      }),
    ).toBe(false);
    expect(
      parseOptions({
        ...baseDisplay,
        available: true,
        unavailable_reason: null,
        coordinator_available: false,
        coordinator_unavailable_reason: "\t\n",
        generation_routes: [],
      }),
    ).toBe(false);
  });

  it("rejects a joiner-only or blank-rendering unavailable reason", async () => {
    const { modelOptionsSchema } = await import(
      "../../src/features/models/modelCatalogue"
    );
    const baseDisplay = makeModel().display;
    const parseOptions = (model: Record<string, unknown>) =>
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [model],
      }).success;
    // A reason of only joiners, zero-widths or blank filler renders as
    // nothing where the model is listed — the snapshot claims the model is
    // down but shows no explanation, exactly like a whitespace-only reason.
    // The set covers the default-ignorable code points (left-to-right
    // mark, variation selectors, invisible operators/separators, soft
    // hyphen, Arabic letter mark, combining grapheme joiner) plus the
    // braille blank and Hangul filler.
    for (const blank of [
      "\u200C",
      "\u200B",
      "\u2800",
      "\u3164",
      " \u200C ",
      "\u200E",
      "\uFE0E",
      "\u2063",
      "\u2061",
      "\u00AD",
      "\u061C",
      "\u034F",
    ]) {
      expect(
        parseOptions({
          ...baseDisplay,
          available: false,
          unavailable_reason: blank,
          generation_routes: [],
        }),
      ).toBe(false);
      expect(
        parseOptions({
          ...baseDisplay,
          available: true,
          unavailable_reason: null,
          coordinator_available: false,
          coordinator_unavailable_reason: blank,
          generation_routes: [],
        }),
      ).toBe(false);
    }
    // A visible reason still parses, including shaping joiners inside words.
    expect(
      parseOptions({
        ...baseDisplay,
        available: false,
        unavailable_reason: "provider quota exceeded",
        generation_routes: [],
      }),
    ).toBe(true);
    expect(
      parseOptions({
        ...baseDisplay,
        available: false,
        unavailable_reason: "می‌خواهم", // ZWNJ inside a Persian word: visible, must pass
        generation_routes: [],
      }),
    ).toBe(true);
  });
});

