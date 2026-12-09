import { describe, expect, it } from "vitest";
import {
  friendlyModelName,
  friendlyRouteName,
  priceDetails,
  type CatalogueModel,
} from "../../src/features/models/modelCatalogue";

describe("friendlyModelName runtime input guard", () => {
  it("strips OpenRouter prefixes and falls back on blank strings", () => {
    expect(friendlyModelName("OpenRouter: Claude 3.7 Sonnet")).toBe(
      "Claude 3.7 Sonnet",
    );
    expect(friendlyModelName("   ")).toBe("Model name unavailable");
  });

  it("falls back on a name that renders blank, and keeps visible shaping", () => {
    // A name of only joiners, zero-widths, blank/filler chars or variation
    // selectors renders as nothing wherever the model is listed, so it
    // reads as the fallback instead of a blank label. Visible Persian
    // shaping (ZWNJ inside words) is kept verbatim.
    for (const blankOnly of ["\u200C\u200D", " \u200C \u200D ", "\u2800", "\u200B", "\u3164\u115F\uFE0F"]) {
      expect(friendlyModelName(blankOnly)).toBe("Model name unavailable");
    }
    expect(friendlyModelName("گزارش پژوهش‌گران")).toBe("گزارش پژوهش‌گران");
    expect(friendlyModelName("\u11FF")).toBe("\u11FF");
    expect(friendlyModelName("\u115F\u1160\u11FF")).toBe("\u115F\u1160\u11FF");
    expect(friendlyModelName("GPT-5")).toBe("GPT-5");
  });

  it("returns fallback label instead of throwing TypeError on non-string runtime inputs", () => {
    for (const invalid of [null, undefined, 123, {}, []]) {
      expect(friendlyModelName(invalid)).toBe("Model name unavailable");
    }
  });
});

describe("friendlyRouteName blank-rendering fallback", () => {
  it("falls back on a route id that renders blank, keeps visible ids", () => {
    for (const blankOnly of ["\u2800", "openai/\u2800", "\u115F", "\u200B", "   "]) {
      expect(friendlyRouteName({ model: blankOnly })).toBe("Model name unavailable");
    }
    expect(friendlyRouteName({ model: "openai/gpt-4o" })).toBe("GPT 4o");
    expect(friendlyRouteName({ model: "anthropic/claude-3.7-sonnet" })).toBe("claude 3.7 sonnet");
    expect(friendlyRouteName({ model: "x/گزارش" })).toBe("گزارش");
  });
});

describe("priceDetails blank-rendering unit fallback", () => {
  it("falls back on a blank-only unit, keeps visible and null units", () => {
    const withUnit = (unit: string | null) =>
      ({
        display: {
          additional_prices: [
            { dimension: "image_output", unit, usd_per_unit: "0.01", status: "known" },
          ],
        },
      }) as unknown as CatalogueModel;
    expect(priceDetails(withUnit("\u2800"))).toEqual([
      { key: "image_output", label: "image output", price: "$0.01", unit: "Unit unavailable" },
    ]);
    expect(priceDetails(withUnit("image"))).toEqual([
      { key: "image_output", label: "image output", price: "$0.01", unit: "image" },
    ]);
    expect(priceDetails(withUnit(null))).toEqual([
      { key: "image_output", label: "image output", price: "$0.01", unit: null },
    ]);
  });
});
