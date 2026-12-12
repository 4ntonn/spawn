import { describe, expect, it } from "vitest";
import { characterRecipe } from "../../src/api/characterMediaSchemas";

const videoRecipe = {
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
  upper_bound_micro_usd: "10000",
  available: true,
  reason: null,
};

describe("characterRecipe frame-image coherence", () => {
  it("accepts keyframes on a reference recipe and none on a prompt-only recipe", () => {
    expect(
      characterRecipe.safeParse({ ...videoRecipe, reference_mode: "image" })
        .success,
    ).toBe(true);
    expect(
      characterRecipe.safeParse({
        ...videoRecipe,
        reference_mode: "prompt",
        max_references: 0,
        max_frame_images: 0,
      }).success,
    ).toBe(true);
  });

  it("rejects a prompt-only recipe that still advertises frame images", () => {
    const parsed = characterRecipe.safeParse({
      ...videoRecipe,
      reference_mode: "prompt",
      max_references: 0,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["max_frame_images"],
            message: "Prompt-only recipe must not advertise frame images",
          }),
        ]),
      );
    }
    expect(
      characterRecipe.safeParse({ ...videoRecipe, max_references: 0 })
        .success,
    ).toBe(false);
  });

  it("rejects a prompt-only recipe that still advertises references", () => {
    const parsed = characterRecipe.safeParse({
      ...videoRecipe,
      reference_mode: "prompt",
      max_frame_images: 0,
      reference_types: ["image"],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["max_references"],
            message: "Prompt-only recipe must not advertise references",
          }),
        ]),
      );
    }
  });
});
