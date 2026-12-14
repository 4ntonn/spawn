import { describe, expect, it } from "vitest";
import {
  friendlyModelName,
  friendlyRouteName,
  priceDetails,
  type CatalogueModel,
} from "../../src/features/models/modelCatalogue";

// A lone combining mark (Mn/Me with no base character) renders as
// nothing on its own, so a model name, route name or price dimension
// made only of such marks must read as the display fallback, exactly
// like the blank-rendering-only values hasVisibleContent already
// catches. Marks attached to a visible base stay verbatim.
describe("display fallbacks for lone combining marks", () => {
  it("friendlyModelName falls back on a name of only lone marks", () => {
    for (const loneOnly of ["\u0301", "\u0301\u0302", " \u20D0 ", "\u093C", "\u2800\u0301"]) {
      expect(friendlyModelName(loneOnly)).toBe("Model name unavailable");
    }
    // Decomposed visible text keeps its marks verbatim.
    expect(friendlyModelName("Cafe\u0301")).toBe("Cafe\u0301");
    expect(friendlyModelName("GPT-5")).toBe("GPT-5");
  });

  it("friendlyRouteName falls back on a route id of only lone marks", () => {
    for (const loneOnly of ["\u0301", "openai/\u0301", "vendor/\u20D0"]) {
      expect(friendlyRouteName({ model: loneOnly })).toBe(
        "Model name unavailable",
      );
    }
    expect(friendlyRouteName({ model: "openai/gpt-4o" })).toBe("GPT 4o");
  });

  it("priceDetails falls back on a dimension of only lone marks", () => {
    const model = {
      display: {
        additional_prices: [
          {
            dimension: "\u0301",
            unit: null,
            usd_per_unit: "0.25",
            status: "unit_unavailable",
          },
          {
            dimension: "image_output",
            unit: null,
            usd_per_unit: "0.25",
            status: "unit_unavailable",
          },
        ],
      },
    } as unknown as CatalogueModel;
    const [lone, visible] = priceDetails(model);
    expect(lone.label).toBe("Price dimension unavailable");
    expect(visible.label).toBe("image output");
  });
});
