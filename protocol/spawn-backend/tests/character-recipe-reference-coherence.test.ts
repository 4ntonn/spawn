import { describe, expect, it } from "vitest";
import { characterRecipe } from "../../src/api/characterMediaSchemas";

const imageRecipe = {
  recipe_id: "recipe_img",
  request: {
    kind: "image" as const,
    model: "openai/gpt-image-2.5-sunburst",
    aspect_ratio: "1:1",
    quality: "auto" as const,
  },
  max_references: 2,
  max_frame_images: 0,
  upper_bound_micro_usd: "10000",
  available: true,
  reason: null,
};

const videoRecipe = {
  ...imageRecipe,
  recipe_id: "recipe_vid",
  request: {
    kind: "video" as const,
    model: "bytedance/seedance-2.5",
    duration: 4,
    resolution: "720p",
    aspect_ratio: "16:9",
    generate_audio: false,
  },
  max_references: 6,
  max_frame_images: 2,
};

describe("characterRecipe reference coherence", () => {
  it("accepts consistent reference_types and reference_mode for image, video, and prompt-only recipes", () => {
    expect(
      characterRecipe.safeParse({
        ...imageRecipe,
        reference_mode: "image",
        reference_types: ["image"],
      }).success,
    ).toBe(true);
    expect(
      characterRecipe.safeParse({
        ...videoRecipe,
        reference_mode: "video",
        reference_types: ["image", "video"],
      }).success,
    ).toBe(true);
    expect(
      characterRecipe.safeParse({
        ...imageRecipe,
        max_references: 0,
        reference_mode: "prompt",
        reference_types: [],
      }).success,
    ).toBe(true);
  });

  it("rejects video references on an image recipe", () => {
    const badTypes = characterRecipe.safeParse({
      ...imageRecipe,
      reference_types: ["video"],
    });
    expect(badTypes.success).toBe(false);
    if (!badTypes.success) {
      expect(badTypes.error.issues[0]?.path).toEqual(["reference_types"]);
    }
    const badMode = characterRecipe.safeParse({
      ...imageRecipe,
      reference_mode: "video",
    });
    expect(badMode.success).toBe(false);
    if (!badMode.success) {
      expect(badMode.error.issues[0]?.path).toEqual(["reference_mode"]);
    }
    expect(
      characterRecipe.safeParse({
        ...videoRecipe,
        reference_types: ["image", "video"],
      }).success,
    ).toBe(true);
    expect(
      characterRecipe.safeParse({
        ...imageRecipe,
        reference_types: ["image"],
      }).success,
    ).toBe(true);
  });

  it("rejects a prompt-only recipe advertising references", () => {
    const bad = characterRecipe.safeParse({
      ...imageRecipe,
      reference_mode: "prompt",
      reference_types: ["image"],
    });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["max_references"],
            message: "Prompt-only recipe must not advertise references",
          }),
        ]),
      );
    }
  });

  it("rejects non-empty reference_types or non-prompt reference_mode when max_references is zero", () => {
    const badTypes = characterRecipe.safeParse({
      ...imageRecipe,
      max_references: 0,
      reference_types: ["image"],
    });
    expect(badTypes.success).toBe(false);
    if (!badTypes.success) {
      expect(badTypes.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["reference_types"],
            message:
              "Recipe with zero max_references must not advertise reference types",
          }),
        ]),
      );
    }

    const badMode = characterRecipe.safeParse({
      ...videoRecipe,
      max_references: 0,
      reference_mode: "video",
    });
    expect(badMode.success).toBe(false);
    if (!badMode.success) {
      expect(badMode.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["reference_mode"],
            message:
              "Recipe with zero max_references must not use a non-prompt reference mode",
          }),
        ]),
      );
    }
  });

  it("rejects reference_types that exclude a non-prompt reference_mode", () => {
    for (const candidate of [
      { ...imageRecipe, reference_mode: "image" as const, reference_types: ["video" as const] },
      { ...videoRecipe, reference_mode: "video" as const, reference_types: ["image" as const] },
      { ...videoRecipe, reference_mode: "video" as const, reference_types: [] },
    ]) {
      const parsed = characterRecipe.safeParse(candidate);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["reference_types"],
              message:
                "Recipe reference_types must include its reference_mode when specified",
            }),
          ]),
        );
      }
    }
  });
});
