import { z } from "zod";

/**
 * Characters that render as nothing on their own: the Unicode
 * Default_Ignorable_Code_Point property (joiners, zero-widths, soft
 * hyphen, variation selectors, invisible operators, bidi marks, …) plus
 * the two blank/filler chars outside that property (U+2800 Braille blank;
 * U+115F Hangul choseong filler and U+11FF Hangul jongseong filler, kept
 * explicit so the set cannot drift if the property ever changes). The property form is deliberate: a
 * hand-kept list of code points drifted before (see #1078 review — an
 * id of only U+200E/U+00AD/U+034F parsed as visible). Stripping them
 * from the validation copy only — visible text keeps its shaping, so
 * Persian text with ZWNJ still parses. `name` is deliberately NOT
 * guarded by this: a blank-rendering display name must not reject the
 * whole catalogue (or the model-options list); it renders as the
 * "Model name unavailable" fallback instead (see friendlyModelName in
 * modelCatalogue.ts). Same pattern as the unavailable-reason guard in
 * modelCatalogue.ts, so the two cannot drift apart.
 */
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\u2800\u115F\u11FF]/gu;
export const hasVisibleContent = (value: string): boolean =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;

const nonBlank = z
  .string()
  .min(1)
  .refine(hasVisibleContent, {
    message: "Must not be empty or whitespace-only",
  });
const rate = z
  .string()
  .regex(/^(0|[1-9][0-9]*)(?:\.[0-9]{1,30})?$/)
  .max(64);
const units: Record<string, string> = {
  request: "request",
  image: "input_image",
  web_search: "search_operation",
  internal_reasoning: "reasoning_token",
  input_cache_read: "cached_input_token_read",
  input_cache_write: "cached_input_token_write",
};
/** Exact S2 e27ab88 projection. No pricing conversion, quotes or new units. */
export const providerDisplaySchema = z
  .object({
    model_selection_id: nonBlank,
    name: z.string().min(1),
    output_modalities: z.array(z.string()),
    input_usd_per_million_tokens: rate.nullable(),
    output_usd_per_million_tokens: rate.nullable(),
    token_price_status: z.enum(["known", "unavailable"]),
    has_conditional_pricing: z.boolean(),
    additional_price_dimensions: z.array(nonBlank),
    additional_prices: z.array(
      z
        .object({
          dimension: nonBlank,
          unit: z.string().nullable(),
          usd_per_unit: rate.nullable(),
          status: z.enum(["known", "price_unavailable", "unit_unavailable"]),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((display, context) => {
    const known =
      display.input_usd_per_million_tokens !== null &&
      display.output_usd_per_million_tokens !== null;
    if ((display.token_price_status === "known") !== known)
      context.addIssue({
        code: "custom",
        path: ["token_price_status"],
        message: "Inconsistent token price status",
      });
    if (
      new Set(display.additional_price_dimensions).size !==
        display.additional_price_dimensions.length ||
      new Set(display.additional_prices.map((price) => price.dimension))
        .size !== display.additional_prices.length ||
      JSON.stringify([...display.additional_price_dimensions].sort()) !==
        JSON.stringify(
          display.additional_prices.map((price) => price.dimension).sort(),
        )
    )
      context.addIssue({
        code: "custom",
        path: ["additional_price_dimensions"],
        message: "Inconsistent price dimensions",
      });
    for (let index = 0; index < display.additional_prices.length; index++) {
      const price = display.additional_prices[index]!;
      const expectedUnit = Object.hasOwn(units, price.dimension)
        ? units[price.dimension]
        : undefined;
      if (
        (price.status === "known" &&
          (!expectedUnit ||
            price.unit !== expectedUnit ||
            price.usd_per_unit === null)) ||
        (price.status === "unit_unavailable" &&
          (expectedUnit !== undefined ||
            price.unit !== null ||
            price.usd_per_unit === null)) ||
        (price.status === "price_unavailable" &&
          (price.usd_per_unit !== null ||
            (price.unit !== null &&
              (!expectedUnit || price.unit !== expectedUnit))))
      )
        context.addIssue({
          code: "custom",
          path: ["additional_prices", index],
          message: "Inconsistent additional price unit",
        });
    }
  });
export type ProviderDisplay = z.infer<typeof providerDisplaySchema>;
