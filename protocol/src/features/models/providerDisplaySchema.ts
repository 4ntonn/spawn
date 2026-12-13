import { z } from "zod";

// Check a validation copy so visible script shaping and wire values survive.
// \p{White_Space} is stripped in this validation-only check because
// JavaScript trim() does not remove U+0085 (NEXT LINE): a value of only
// U+0085 (or U+2800 + U+0085) otherwise reads as visible content.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115F\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
export const hasVisibleContent = (value: string): boolean =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;

const nonBlank = z
  .string()
  .min(1)
  .refine(hasVisibleContent, {
    message: "Must not be empty or whitespace-only",
  });
const priceDimension = z.string().min(1).refine(value => value.trim().length > 0, {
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
    additional_price_dimensions: z.array(priceDimension),
    additional_prices: z.array(
      z
        .object({
          dimension: priceDimension,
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
    // Retained blank-rendering dimensions stay (they render as
    // "Price dimension unavailable"), but two dimensions that render
    // as the same label are one dimension listed twice, with two
    // price rows for it. The key follows priceDetails' label
    // projection (underscores become spaces, no visible content
    // falls back to the unavailable label), stripping only
    // blank-rendering code points and edge padding: internal
    // visible whitespace still distinguishes dimensions.
    const renderedDimensions = display.additional_price_dimensions.map(
      (dimension) => {
        const label = dimension.replaceAll("_", " ");
        if (!hasVisibleContent(label)) return "\u0000unavailable";
        return label
          .replace(
            /[\p{Default_Ignorable_Code_Point}\u2800\u115F\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu,
            "",
          )
          .replace(/^[\p{White_Space}\p{Cc}]+|[\p{White_Space}\p{Cc}]+$/gu, "");
      },
    );
    if (
      new Set(renderedDimensions).size !== renderedDimensions.length ||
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
