import { z } from "zod";
import { hasVisibleLabel } from "../../api/visibleText";
import type { ModelRoute } from "../../api/types";
import { hasVisibleContent, providerDisplaySchema } from "./providerDisplaySchema";

// Catalogue identity and architecture strings must contain visible
// characters: a blank-rendering canonical slug, tokenizer, input modality
// or supported parameter names nothing while rendering as an empty entry,
// and distinct blank values are indistinguishable in the snapshot.
// (Output modalities stay plain: retained snapshots may carry empty
// entries that the price summary already drops.)
const visibleCatalogueString = z
  .string()
  .refine(
    (value) =>
      hasVisibleLabel(value),
    "Must contain visible text",
  );
const modelSchema = z
  .object({
    display: providerDisplaySchema,
    id: z.string().min(1),
    name: z.string().min(1),
    canonical_slug: visibleCatalogueString.optional(),
    context_length: z.number().int().nonnegative().nullable(),
    expiration_date: z.union([z.iso.date(), z.iso.datetime()]).nullable().optional(),
    architecture: z.object({
      input_modalities: z
        .array(visibleCatalogueString)
        .refine(
          (modalities) => new Set(modalities).size === modalities.length,
          "Duplicate input modality",
        ),
      output_modalities: z.array(z.string()),
      tokenizer: visibleCatalogueString.optional(),
    }),
    pricing: z.record(z.string(), z.unknown()),
    supported_parameters: z
      .array(visibleCatalogueString)
      .refine(
        (parameters) => new Set(parameters).size === parameters.length,
        "Duplicate supported parameter",
      ),
  })
  .superRefine((model, context) => {
    if (
      !hasVisibleLabel(projectedOfficialName(model.name)) ||
      model.display.name !== projectedOfficialName(model.name) ||
      model.display.model_selection_id !== model.id ||
      JSON.stringify([...model.display.output_modalities].sort()) !==
        JSON.stringify([...model.architecture.output_modalities].sort())
    )
      context.addIssue({
        code: "custom",
        message: "Catalogue display identity mismatch",
      });
  });
export type CatalogueModel = z.infer<typeof modelSchema>;
export const catalogueSchema = z
  .object({
    schema_version: z.literal("spawn.model-catalogue.v1"),
    fetched_at: z.string().datetime(),
    source_catalogue_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    models: z.array(modelSchema),
    total_count: z.number().int().nonnegative(),
    complete: z.literal(true),
    links: z.object({ next: z.null() }),
  })
  .superRefine((value, context) => {
    if (
      value.models.length !== value.total_count ||
      new Set(value.models.map((m) => m.id)).size !== value.models.length
    )
      context.addIssue({
        code: "custom",
        message: "Incomplete or duplicate catalogue",
      });
  });
export type ModelCatalogue = z.infer<typeof catalogueSchema>;
// Route and recommendation identifiers need visible content while
// retaining script shaping: a recommended/alternative model id (or a
// recommendations key) of only blank rendering names no model, and
// trim() alone lets it through.
// \p{White_Space} covers U+0085 (NEXT LINE), which trim() does not remove.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115F\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const nonBlankVisible = z
  .string()
  .trim()
  .refine((value) => hasVisibleLabel(value), {
    message: "Must not be empty or whitespace-only",
  });
// Record keys are validated without transforming them: trimming a key
// would silently collapse two distinct keys (e.g. "default" and
// " default ") into one entry, dropping a recommendation.
const nonBlankVisibleKey = z.string().refine(
  (value) => hasVisibleLabel(value),
  { message: "Must not be empty or whitespace-only" },
);
// Retained reasons keep the reader's previous shape; blank-rendering text
// gets a display fallback without rejecting healthy rows in the snapshot.
const nonBlankReason = z
  .string()
  .refine((value) => value.trim().length > 0, {
    message: "Must not be empty or whitespace-only",
  })
  .transform(value => hasVisibleLabel(value)
    ? value
    : "Reason unavailable");
export const modelRecommendationSchema = z
  .object({
    recommended_model_id: nonBlankVisible.nullable(),
    alternative_model_ids: z.array(nonBlankVisible).max(4),
  })
  .superRefine((value, context) => {
    if (
      new Set(value.alternative_model_ids).size !==
      value.alternative_model_ids.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["alternative_model_ids"],
        message: "Duplicate alternative_model_ids entry",
      });
    }
    if (
      value.recommended_model_id !== null &&
      value.alternative_model_ids.includes(value.recommended_model_id)
    ) {
      context.addIssue({
        code: "custom",
        path: ["alternative_model_ids"],
        message: "alternative_model_ids must not repeat recommended_model_id",
      });
    }
  });
export type ModelRecommendation = z.infer<typeof modelRecommendationSchema>;
export const modelOptionsSchema = z
  .object({
    schema_version: z.literal("spawn.model-options.v1"),
    snapshot_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    observed_at: z.string().datetime(),
    models: z.array(
      providerDisplaySchema.safeExtend({
        available: z.boolean(),
        unavailable_reason: nonBlankReason.nullable(),
        coordinator_available: z.boolean().optional(),
        coordinator_unavailable_reason: nonBlankReason.nullable().optional(),
        generation_routes: z
          .array(
            z.object({
              route_id: nonBlankVisible,
              pricing_version: nonBlankVisible,
            }),
          )
          .refine(
            (routes) =>
              new Set(routes.map((route) => route.route_id)).size ===
              routes.length,
            { message: "Duplicate generation_routes route_id" },
          ),
      }),
    ),
    recommendations: z.record(nonBlankVisibleKey, modelRecommendationSchema).optional(),
  })
  .superRefine((value, context) => {
    const modelIds = new Set(value.models.map((model) => model.model_selection_id));
    if (modelIds.size !== value.models.length) {
      context.addIssue({
        code: "custom",
        path: ["models"],
        message: "Duplicate model_selection_id in model options",
      });
    }
    const seenRouteIds = new Set<string>();
    for (let i = 0; i < value.models.length; i++) {
      const model = value.models[i];
      for (let j = 0; j < model.generation_routes.length; j++) {
        const routeId = model.generation_routes[j].route_id;
        if (seenRouteIds.has(routeId)) {
          context.addIssue({
            code: "custom",
            path: ["models", i, "generation_routes", j, "route_id"],
            message: "Duplicate generation_routes route_id across model options",
          });
        }
        seenRouteIds.add(routeId);
      }
      if (model.available && model.unavailable_reason !== null) {
        context.addIssue({
          code: "custom",
          path: ["models", i, "unavailable_reason"],
          message: "Available model cannot have an unavailable_reason",
        });
      }
      if (!model.available && model.unavailable_reason === null) {
        context.addIssue({
          code: "custom",
          path: ["models", i, "unavailable_reason"],
          message: "Unavailable model must have an unavailable_reason",
        });
      }
      if (!model.available && model.coordinator_available === true) {
        context.addIssue({
          code: "custom",
          path: ["models", i, "coordinator_available"],
          message:
            "Unavailable model cannot have coordinator_available set to true",
        });
      }
      if (
        model.coordinator_available &&
        model.coordinator_unavailable_reason != null
      ) {
        context.addIssue({
          code: "custom",
          path: ["models", i, "coordinator_unavailable_reason"],
          message:
            "Coordinator-available model cannot have a coordinator_unavailable_reason",
        });
      }
      if (
        model.coordinator_available === undefined &&
        model.coordinator_unavailable_reason != null
      ) {
        context.addIssue({
          code: "custom",
          path: ["models", i, "coordinator_unavailable_reason"],
          message:
            "coordinator_unavailable_reason requires coordinator_available",
        });
      }
      if (
        model.coordinator_available === false &&
        model.coordinator_unavailable_reason == null
      ) {
        context.addIssue({
          code: "custom",
          path: ["models", i, "coordinator_unavailable_reason"],
          message:
            "Coordinator-unavailable model must have a coordinator_unavailable_reason",
        });
      }
    }
    for (const [key, rec] of Object.entries(value.recommendations ?? {})) {
      if (
        rec.recommended_model_id !== null &&
        !modelIds.has(rec.recommended_model_id)
      ) {
        context.addIssue({
          code: "custom",
          path: ["recommendations", key, "recommended_model_id"],
          message: "recommended_model_id must reference a model in models",
        });
      }
      for (let i = 0; i < rec.alternative_model_ids.length; i++) {
        if (!modelIds.has(rec.alternative_model_ids[i])) {
          context.addIssue({
            code: "custom",
            path: ["recommendations", key, "alternative_model_ids", i],
            message: "alternative_model_ids entry must reference a model in models",
          });
        }
      }
    }
  });
export type ModelOptions = z.infer<typeof modelOptionsSchema>;
/** UI labels only; canonical IDs and transport provenance remain untouched. */
export function friendlyModelName(value: unknown): string {
  if (typeof value !== "string") return "Model name unavailable";
  const shown = value.replace(/\bopenrouter\b\s*[:/|-]?\s*/gi, "").trim();
  // A name of only joiners, zero-widths or blank/filler chars renders as
  // nothing wherever the model is listed, so it reads as the fallback.
  // The check runs on the shown copy only, so visible Persian shaping
  // (ZWNJ inside words) is returned verbatim.
  return hasVisibleContent(shown) ? shown : "Model name unavailable";
}
export function friendlyRouteName(
  model: Pick<ModelRoute, "model">,
  catalogue?: ModelCatalogue,
): string {
  const matched = catalogue?.models.find(
    (candidate) => candidate.id === model.model,
  );
  if (matched) return friendlyModelName(matched.display.name);
  // A variant suffix is meaningful; never reduce :free/:batch to the suffix alone.
  const shown = (model.model.split("/").at(-1) || model.model)
    .replace(/[-_]/g, " ")
    .replace(/^gpt\b/i, "GPT");
  return hasVisibleContent(shown) ? shown : "Model name unavailable";
}
/** Exact decimal display; no floating-point conversion or billing mutation. */
export function basePrice(value: unknown): string {
  if (value === "-1") return "Variable";
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value))
    return "Unavailable";
  const [whole, fraction = ""] = value.split(".");
  let digits = (whole + fraction).replace(/^0+(?=\d)/, "");
  const scale = fraction.length;
  if (scale < 0) digits += "0".repeat(-scale);
  const decimalPlaces = Math.max(0, scale);
  digits = digits.padStart(decimalPlaces + 1, "0");
  const integer = decimalPlaces ? digits.slice(0, -decimalPlaces) : digits;
  const remainder = decimalPlaces
    ? digits.slice(-decimalPlaces).replace(/0+$/, "")
    : "";
  return "$" + integer + "." + remainder.padEnd(2, "0");
}
function knownBasePrice(value: unknown): string | null {
  const formatted = basePrice(value);
  return formatted.startsWith("$") ? formatted : null;
}
export function executionRoute(
  model: CatalogueModel,
  routes: ModelRoute[],
): ModelRoute | null {
  // Catalogue membership is never permission or qualification of a new route.
  const modelInputPrice = knownBasePrice(
    model.display.input_usd_per_million_tokens,
  );
  const modelOutputPrice = knownBasePrice(
    model.display.output_usd_per_million_tokens,
  );
  // Modality spellings vary by source ("Text", "IMAGE"); compare
  // case-insensitively, mirroring outputPriceSummary's normalization.
  // Strip blank-rendering characters (e.g. a zero-width space attached to "text")
  // before trimming/lowercasing, so such names still match the route modality.
  const normalizeModality = (value: string) =>
    value.replace(BLANK_RENDERING, "").trim().toLowerCase();
  const inputModalities = model.architecture.input_modalities.map(normalizeModality);
  const outputModalities = [
    ...new Set(
      model.architecture.output_modalities
        .map(normalizeModality)
        // Retained snapshots may carry empty output entries, and a
        // blank-rendering entry names no modality; outputPriceSummary
        // drops both, so they must not count as a second modality here.
        .filter((value) => hasVisibleContent(value)),
    ),
  ];
  if (
    model.display.token_price_status !== "known" ||
    modelInputPrice === null ||
    modelOutputPrice === null ||
    !inputModalities.includes("text") ||
    outputModalities.length !== 1 ||
    outputModalities[0] !== "text"
  )
    return null;
  return (
    routes.find(
      (route) =>
        route.model === model.id &&
        route.purpose === "generation" &&
        route.enabled === true &&
        route.authorized !== false &&
        route.configured === true &&
        route.available === true &&
        route.pricing_version !== null &&
        hasVisibleContent(route.pricing_version) &&
        route.input_micro_usd_per_token !== null &&
        route.output_micro_usd_per_token !== null &&
        knownBasePrice(route.input_micro_usd_per_token) === modelInputPrice &&
        knownBasePrice(route.output_micro_usd_per_token) === modelOutputPrice &&
        route.supported_output_schema === "spawn_action_v1",
    ) ?? null
  );
}
export function priceDetails(model: CatalogueModel) {
  return model.display.additional_prices.map((price) => ({
    key: price.dimension,
    label: hasVisibleContent(price.dimension.replaceAll("_", " "))
      ? price.dimension.replaceAll("_", " ")
      : "Price dimension unavailable",
    price:
      price.status === "known"
        ? basePrice(price.usd_per_unit)
        : price.status === "unit_unavailable"
          ? "Unit unverified"
          : "Unavailable",
    unit:
      price.status === "known"
        ? (price.unit?.replaceAll("_", " ") ?? null)
        : null,
  }));
}
export function tokenRate(model: CatalogueModel, key: "prompt" | "completion") {
  return basePrice(
    key === "prompt"
      ? model.display.input_usd_per_million_tokens
      : model.display.output_usd_per_million_tokens,
  );
}
export function modelAvailability(
  model: CatalogueModel,
  routes: ModelRoute[],
): string {
  if (model.display.token_price_status !== "known") return "Price unavailable";
  if (executionRoute(model, routes)) return "Configured in SPAWN";
  return "Not enabled";
}

/** Verify S2's exact name projection only; price projection stays with S2. */
function projectedOfficialName(raw: string): string {
  return raw
    .replace(/^[^:]+:\s*/, "")
    .replace(/\bOpenRouter\b[:\s-]*/gi, "")
    .trim();
}

/** Media output units must never be inferred from a zero token base rate. */
export function outputPriceSummary(model: CatalogueModel) {
  const normalized = model.architecture.output_modalities
    .map((value) => value.replace(BLANK_RENDERING, "").trim().toLowerCase())
    // A modality of only zero-width/blank-rendering characters survives the
    // length filter and would be labelled " output"; it names no media
    // output, so drop it like the empty entries.
    .filter((value) => hasVisibleContent(value));
  const media = [...new Set(normalized.filter((value) => value !== "text"))];
  return [
    ...media.map((value) => {
      const price = priceDetails(model).find(
        (price) => price.key === value + "_output",
      );
      return {
        label: value[0].toUpperCase() + value.slice(1) + " output",
        price: price?.unit ? price.price : "Price not verified",
        unit: price?.unit ?? null,
      };
    }),
    ...(normalized.includes("text")
      ? [{
          label: "Token output base / 1M",
          price: tokenRate(model, "completion"),
          unit: null,
        }]
      : []),
  ];
}

