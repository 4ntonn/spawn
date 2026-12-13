import { describe, expect, it } from "vitest";
import {
  basePrice,
  catalogueSchema,
  executionRoute,
  friendlyModelName,
  modelAvailability,
  modelOptionsSchema,
  outputPriceSummary,
  priceDetails,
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
  it("keeps a text-only route when the catalogue repeats the text modality", () => {
    const model = makeModel({
      architecture: { input_modalities: ["text"], output_modalities: ["Text", " text "] },
    });
    const route = makeRoute();
    expect(executionRoute(model, [route])).toBe(route);
  });
  it.each(["\u200C", "\u2800"])("keeps mixed catalogue and options rows with a retained price dimension: %s", dimension => {
    const good = makeModel();
    const other = makeModel({
      id: "vendor/other",
      name: "Other",
      display: {
        ...good.display,
        model_selection_id: "vendor/other",
        name: "Other",
        additional_price_dimensions: [dimension],
        additional_prices: [{ dimension, unit: null, usd_per_unit: "0.25", status: "unit_unavailable" }],
      },
    });
    const catalogue = catalogueSchema.parse({
      schema_version: "spawn.model-catalogue.v1",
      fetched_at: "2026-12-01T00:00:00Z",
      source_catalogue_sha256: "a".repeat(64),
      total_count: 2,
      complete: true,
      links: { next: null },
      models: [good, other],
    });
    const route = makeRoute();
    expect(catalogue.models).toEqual([good, other]);
    expect(executionRoute(catalogue.models[0], [route])).toBe(route);
    expect(priceDetails(catalogue.models[1])).toEqual([
      { key: dimension, label: "Price dimension unavailable", price: "Unit unverified", unit: null },
    ]);
    const models = [
      { ...good.display, available: true, unavailable_reason: null, generation_routes: [{ route_id: route.route_id, pricing_version: "v1" }] },
      { ...other.display, available: false, unavailable_reason: "Provider unavailable", generation_routes: [] },
    ];
    const options = modelOptionsSchema.parse({
      schema_version: "spawn.model-options.v1",
      snapshot_sha256: "b".repeat(64),
      observed_at: "2026-12-01T00:00:00Z",
      models,
    });
    expect(options.models).toEqual(models);
  });

    it("checks the price label through the catalogue reader", () => {
      const model = makeModel();
      const snapshot = {
        schema_version: "spawn.model-catalogue.v1",
        fetched_at: "2026-12-01T00:00:00Z",
        source_catalogue_sha256: "a".repeat(64),
        total_count: 1,
        complete: true,
        links: { next: null },
        models: [model],
      };
      for (const dimension of ["_", "__"]) {
        const row = {
          dimension,
          unit: null as string | null,
          usd_per_unit: "0.01",
          status: "unit_unavailable" as const,
        };
        model.display.additional_price_dimensions = [row.dimension];
        model.display.additional_prices = [{ ...row }];
        const [detail] = priceDetails(catalogueSchema.parse(snapshot).models[0]);
        expect(detail.key).toBe(dimension);
        expect(detail.label).toBe("Price dimension unavailable");
        expect(detail).toEqual({
          key: dimension,
          label: "Price dimension unavailable",
          price: "Unit unverified",
          unit: null,
        });
      }
      const row = {
        dimension: "_",
        unit: null as string | null,
        usd_per_unit: "0.01",
        status: "unit_unavailable" as const,
      };
      model.display.additional_price_dimensions = ["image_output"];
      for (const unit of ["\u2800", "image", null]) {
        model.display.additional_prices = [
          { ...row, dimension: "image_output", status: "known" as const, unit },
      ];
        const result = catalogueSchema.safeParse(snapshot);
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error.issues[0].message).toBe(
            "Inconsistent additional price unit",
        );
      }
    });
  
  it("keeps both provider rows readable when one name needs a display fallback", () => {
    // One provider's display name is only U+200C, which renders as nothing.
    // The catalogue must still read — both models — and the blank name must
    // render as the fallback, not reject the whole list (the head of #1078
    // rejected the catalogue at the second display name instead).
    const good = makeModel();
    const name = "\u200C";
    const other = makeModel({
      id: "vendor/other",
      name,
      display: { ...good.display, model_selection_id: "vendor/other", name },
    });
    const result = catalogueSchema.safeParse({
      schema_version: "spawn.model-catalogue.v1",
      fetched_at: "2026-12-01T00:00:00Z",
      source_catalogue_sha256: "a".repeat(64),
      total_count: 2,
      complete: true,
      links: { next: null },
      models: [good, other],
    });
    const outcome = result.success
      ? result.data.models.map((m) => m.id)
      : result.error.issues.map((i) => i.path.join("."));
    expect(outcome).toEqual([good.id, other.id]);
    expect(friendlyModelName(other.display.name)).toBe("Model name unavailable");
    expect(friendlyModelName(good.display.name)).toBe("GPT-5");
  });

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

  it("ignores empty or blank-rendering output modalities in executionRoute", () => {
    // Retained snapshots may carry empty output entries (see the schema
    // comment): outputPriceSummary drops them, so a text model whose only
    // other entries render as nothing is still text-only. Counting them as
    // a second modality reports a configured route as Not enabled.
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
            output_modalities: ["", " \u200b", "text"],
          },
          display: {
            ...makeModel().display,
            output_modalities: ["", " \u200b", "text"],
          },
        }),
      ],
    });
    const route = makeRoute();
    expect(outputPriceSummary(parsed.models[0])).toEqual([
      { label: "Token output base / 1M", price: "$10.00", unit: null },
    ]);
    expect(executionRoute(parsed.models[0], [route])).toBe(route);
    expect(modelAvailability(parsed.models[0], [route])).toBe(
      "Configured in SPAWN",
    );
    // A real second modality still refuses the text-only route.
    const imageModel = makeModel({
      architecture: {
        input_modalities: ["text"],
        output_modalities: ["", "image", "text"],
      },
      display: {
        ...makeModel().display,
        output_modalities: ["", "image", "text"],
      },
    });
    expect(executionRoute(imageModel, [route])).toBeNull();
  });

  it("strips blank-rendering characters attached to a real modality name", () => {
    const route = makeRoute();
    const outputModel = makeModel({
      architecture: { input_modalities: ["text"], output_modalities: ["text\u200b"] },
      display: { ...makeModel().display, output_modalities: ["text\u200b"] },
    });
    expect(executionRoute(outputModel, [route])).toBe(route);
    expect(modelAvailability(outputModel, [route])).toBe("Configured in SPAWN");
    const inputModel = makeModel({
      architecture: { input_modalities: ["text\u200b"], output_modalities: ["text"] },
    });
    expect(executionRoute(inputModel, [route])).toBe(route);
    expect(modelAvailability(inputModel, [route])).toBe("Configured in SPAWN");
    const bothModel = makeModel({
      architecture: { input_modalities: ["text", "text\u200b"], output_modalities: ["text", "text\u200b"] },
      display: { ...makeModel().display, output_modalities: ["text", "text\u200b"] },
    });
    expect(executionRoute(bothModel, [route])).toBe(route);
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

    // Blank-rendering-only versions survive trim() but name no pricing
    // version a reader can see, matching generation_routes' nonBlankVisible.
    for (const pricing_version of ["\u2800", "\u200B", "\u115F", "\u0085"]) {
      expect(executionRoute(model, [makeRoute({ pricing_version })])).toBeNull();
    }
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

  it("rejects NEL-only route identifiers and falls back on a NEL-only reason", async () => {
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
      });
    // U+0085 (NEXT LINE) is Unicode White_Space, but JavaScript trim()
    // does not remove it, so a route id / pricing version of only U+0085
    // (or U+2800 + U+0085) otherwise survives the blank-rendering guard.
    for (const blankOnly of ["\u0085", "\u2800\u0085"]) {
      expect(
        parseOptions({
          ...baseDisplay,
          available: true,
          unavailable_reason: null,
          generation_routes: [{ route_id: blankOnly, pricing_version: "v1" }],
        }).success,
      ).toBe(false);
      expect(
        parseOptions({
          ...baseDisplay,
          available: true,
          unavailable_reason: null,
          generation_routes: [{ route_id: "r1", pricing_version: blankOnly }],
        }).success,
      ).toBe(false);
    }
    const parsed = parseOptions({
      ...baseDisplay,
      available: false,
      unavailable_reason: "\u2800\u0085",
      generation_routes: [],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.models[0].unavailable_reason).toBe(
        "Reason unavailable",
      );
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

  it.each(["unavailable_reason", "coordinator_unavailable_reason"] as const)("keeps a healthy selectable sibling when %s needs a display fallback", async field => {
    const { modelOptionsSchema } = await import("../../src/features/models/modelCatalogue");
    const baseDisplay = makeModel().display;
    const healthy = {
      ...baseDisplay,
      available: true,
      unavailable_reason: null,
      generation_routes: [{ route_id: "route_1", pricing_version: "v1" }],
    };
    const parseOptions = (reason: string, displayedReason: string) => {
      const other = {
        ...baseDisplay,
        model_selection_id: "vendor/other",
        name: "Other",
        available: field === "coordinator_unavailable_reason",
        unavailable_reason: field === "unavailable_reason" ? reason : null,
        ...(field === "coordinator_unavailable_reason"
          ? { coordinator_available: false, coordinator_unavailable_reason: reason }
          : {}),
        generation_routes: [],
      };
      const snapshot = {
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [healthy, other],
      };
      const result = modelOptionsSchema.parse(snapshot);
      expect(result.models).toEqual([healthy, { ...other, [field]: displayedReason }]);
      expect(result.snapshot_sha256).toBe(snapshot.snapshot_sha256);
      expect(other[field]).toBe(reason);
    };
    for (const blank of [
      "\u200C", "\u200B", "\u2800", "\u3164", " \u200C ", "\u200E",
      "\uFE0E", "\u2063", "\u2061", "\u00AD", "\u061C", "\u034F",
    ]) parseOptions(blank, "Reason unavailable");
    for (const reason of ["provider quota exceeded", "می‌خواهم"]) parseOptions(reason, reason);
  });

  it("rejects blank-rendering generation route ids and pricing versions", async () => {
    const { modelOptionsSchema } = await import(
      "../../src/features/models/modelCatalogue"
    );
    const baseDisplay = makeModel().display;
    const parseOptions = (routes: Array<Record<string, string>>) =>
      modelOptionsSchema.safeParse({
        schema_version: "spawn.model-options.v1",
        snapshot_sha256: "a".repeat(64),
        observed_at: "2026-12-01T00:00:00Z",
        models: [
          {
            ...baseDisplay,
            available: true,
            unavailable_reason: null,
            generation_routes: routes,
          },
        ],
      }).success;
    // A route id / pricing version renders in the model-options listing, so
    // a value of only blank-rendering characters is an unusable, invisible
    // identifier — the same hole #1078 closed for model_selection_id and
    // price dimensions, here in generation_routes, which has no referential
    // check to catch it.
    for (const blankOnly of ["\u200C\u200D", "\u2800", "\u200E", "\u00AD", "\u1160"]) {
      expect(parseOptions([{ route_id: blankOnly, pricing_version: "v1" }])).toBe(
        false,
      );
      expect(parseOptions([{ route_id: "r1", pricing_version: blankOnly }])).toBe(
        false,
      );
    }
    expect(parseOptions([{ route_id: "r1", pricing_version: "v1" }])).toBe(true);
    for (const value of ["\u11FF", "\u115F\u1160\u11FF"]) {
      expect(parseOptions([{ route_id: value, pricing_version: "v1" }])).toBe(true);
      expect(parseOptions([{ route_id: "r1", pricing_version: value }])).toBe(true);
    }
    expect(
      parseOptions([{ route_id: "vendor/\u06af\u0632\u0627\u0631\u0634", pricing_version: "v1" }]),
    ).toBe(true);
  });
});

