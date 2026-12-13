import { describe, expect, it } from "vitest";
import { characterRecipe } from "../../src/api/characterMediaSchemas";

function makeRecipe(referenceTypes: ("image" | "video")[] | undefined) {
  return {
    recipe_id: "recipe_1",
    reference_mode: "image" as const,
    request: {
      kind: "image" as const,
      model: "openai/gpt-image-2.5-flare",
      aspect_ratio: "1:1",
      quality: "low" as const,
    },
    max_references: 2,
    reference_types: referenceTypes,
    max_frame_images: 0,
    upper_bound_micro_usd: "1000",
    available: true,
    reason: null,
  };
}

describe("character recipe reference types", () => {
  it("accepts named reference types and an omitted list", () => {
    expect(characterRecipe.safeParse(makeRecipe(["image"])).success).toBe(true);
    expect(characterRecipe.safeParse(makeRecipe(undefined)).success).toBe(true);
  });

  it("refuses an empty reference_types list", () => {
    expect(characterRecipe.safeParse(makeRecipe([])).success).toBe(false);
  });
});
