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

  it("rejects prompt-only model recipes advertising references", () => {
    // characterRequest is prompt-only for reviewed Recraft image models and
    // for native (no-slash) starter models: input_references must be empty,
    // and a native video request takes no frame_images either. A recipe for
    // one of those models must not advertise inputs its request cannot take.
    const recraftRecipe = {
      ...imageRecipe,
      request: {
        kind: "image" as const,
        model: "recraft/recraft-v4",
        aspect_ratio: "1:1",
        quality: "auto" as const,
      },
      max_references: 0,
    };
    expect(characterRecipe.safeParse(recraftRecipe).success).toBe(true);
    expect(
      characterRecipe.safeParse({ ...recraftRecipe, max_references: 2 })
        .success,
    ).toBe(false);

    const nativeRecipe = {
      ...imageRecipe,
      request: {
        kind: "video" as const,
        model: "gen4.5",
        duration: 2,
        resolution: "720p",
        aspect_ratio: "9:16",
        generate_audio: false,
      },
      max_references: 0,
      max_frame_images: 0,
    };
    expect(characterRecipe.safeParse(nativeRecipe).success).toBe(true);
    expect(
      characterRecipe.safeParse({ ...nativeRecipe, max_references: 1 })
        .success,
    ).toBe(false);
    expect(
      characterRecipe.safeParse({ ...nativeRecipe, max_frame_images: 1 })
        .success,
    ).toBe(false);
  });

  it("rejects a Runway Gen-4.5 recipe advertising references or two keyframes", () => {
    // characterRequest allows runway/gen-4.5 no input_references and at
    // most one first_frame keyframe, so its reference budget (keyframes
    // included, per the guard above) is one.
    const runwayRecipe = {
      ...videoRecipe,
      request: {
        kind: "video" as const,
        model: "runway/gen-4.5",
        duration: 4,
        resolution: "720p",
        aspect_ratio: "16:9",
        generate_audio: false,
      },
      max_references: 1,
      max_frame_images: 1,
    };
    expect(characterRecipe.safeParse(runwayRecipe).success).toBe(true);
    expect(
      characterRecipe.safeParse({ ...runwayRecipe, max_references: 2 })
        .success,
    ).toBe(false);
    expect(
      characterRecipe.safeParse({ ...runwayRecipe, max_frame_images: 2 })
        .success,
    ).toBe(false);
    // The one reference Gen-4.5 takes is a first-frame image: a video
    // reference mode/type advertises a motion-video input its request
    // rejects, while the image and prompt-only shapes stay valid.
    expect(
      characterRecipe.safeParse({
        ...runwayRecipe,
        reference_mode: "image" as const,
        reference_types: ["image" as const],
      }).success,
    ).toBe(true);
    expect(
      characterRecipe.safeParse({
        ...runwayRecipe,
        max_references: 0,
        max_frame_images: 0,
        reference_mode: "prompt" as const,
      }).success,
    ).toBe(true);
    expect(
      characterRecipe.safeParse({
        ...runwayRecipe,
        reference_mode: "video" as const,
        reference_types: ["video" as const],
      }).success,
    ).toBe(false);
    expect(
      characterRecipe.safeParse({
        ...runwayRecipe,
        reference_types: ["image" as const, "video" as const],
      }).success,
    ).toBe(false);
    // The keyframe is the only reference Gen-4.5 can take, so a
    // reference budget without a frame budget promises an image
    // reference no valid request can supply.
    expect(
      characterRecipe.safeParse({
        ...runwayRecipe,
        max_frame_images: 0,
        reference_mode: "image" as const,
        reference_types: ["image" as const],
      }).success,
    ).toBe(false);
  });
});
