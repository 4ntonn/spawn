import { describe, expect, it } from "vitest";
import { characterRecipe } from "../../src/api/characterMediaSchemas";

const imageRecipe = {
  recipe_id: "recipe_1",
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

describe("characterRecipe coherence", () => {
  it("accepts coherent available and unavailable recipes", () => {
    expect(characterRecipe.safeParse(imageRecipe).success).toBe(true);
    expect(characterRecipe.safeParse(videoRecipe).success).toBe(true);
    expect(
      characterRecipe.safeParse({
        ...imageRecipe,
        available: false,
        reason: "Provider disabled",
      }).success,
    ).toBe(true);
  });

  it("rejects an unavailable recipe with no reason", () => {
    for (const reason of [null, "", "   "]) {
      expect(
        characterRecipe.safeParse({ ...imageRecipe, available: false, reason })
          .success,
        `reason=${JSON.stringify(reason)}`,
      ).toBe(false);
    }
  });

  it("rejects frame images on an image recipe", () => {
    // frame_images exist only on the video request shape; an image
    // recipe advertising keyframes promises an input it cannot take.
    expect(
      characterRecipe.safeParse({ ...imageRecipe, max_frame_images: 1 })
        .success,
    ).toBe(false);
  });

  it("rejects an image recipe promising more references than an image request can carry", () => {
    // characterRequest caps image input_references at 4 (video at 6).
    expect(
      characterRecipe.safeParse({ ...imageRecipe, max_references: 4 })
        .success,
    ).toBe(true);
    expect(
      characterRecipe.safeParse({ ...imageRecipe, max_references: 5 })
        .success,
    ).toBe(false);
  });
});
