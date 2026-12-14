import { describe, expect, it } from "vitest";
import { characterRecipe } from "../../src/api/characterMediaSchemas";

function makeRecipe(overrides: Record<string, unknown> = {}) {
  return {
    recipe_id: "recipe_1",
    request: {
      kind: "image" as const,
      model: "openai/gpt-image-2.5-flare",
      aspect_ratio: "1:1",
      quality: "low" as const,
    },
    max_references: 2,
    reference_types: ["image"] as ("image" | "video")[] | undefined,
    max_frame_images: 0,
    upper_bound_micro_usd: "1000",
    available: true,
    reason: null,
    ...overrides,
  };
}

describe("character recipe reference types", () => {
  it("accepts named reference types and an omitted list", () => {
    expect(characterRecipe.safeParse(makeRecipe()).success).toBe(true);
    expect(
      characterRecipe.safeParse(makeRecipe({ reference_types: undefined }))
        .success,
    ).toBe(true);
  });

  it("keeps the prompt-only empty list with zero max_references", () => {
    expect(
      characterRecipe.safeParse(
        makeRecipe({
          reference_mode: "prompt",
          max_references: 0,
          reference_types: [],
        }),
      ).success,
    ).toBe(true);
  });

  it("refuses an empty list beside a positive reference budget", () => {
    // No reference_mode: the mode-inclusion guard cannot be what refuses
    // this, so the empty list itself is the contradiction.
    const result = characterRecipe.safeParse(
      makeRecipe({ reference_types: [] }),
    );
    expect(result.success).toBe(false);
    if (!result.success)
      expect(
        result.error.issues.some((i) => i.path[0] === "reference_types"),
      ).toBe(true);
  });
});
