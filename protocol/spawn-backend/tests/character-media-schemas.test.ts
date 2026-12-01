import { describe, expect, it } from "vitest";
import { characterSettings } from "../../src/api/characterMediaSchemas";

describe("characterSettings model-kind gate", () => {
  it.each([
    { kind: "image", model: "openai/gpt-6.1-sol", aspect_ratio: "1:1", quality: "auto" },
    { kind: "video", model: "openai/gpt-6.1-sol", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false },
    { kind: "image", model: "runway/gen-4.5", aspect_ratio: "16:9", quality: "auto" },
    { kind: "image", model: "bytedance/seedance-2.5", aspect_ratio: "16:9", quality: "auto" },
    { kind: "image", model: "gen4.5", aspect_ratio: "9:16", quality: "low" },
    { kind: "video", model: "openai/gpt-image-2.5-sunburst", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false },
    { kind: "video", model: "openai/gpt-image-2.5-flare", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false },
    { kind: "video", model: "gpt_image_2_5_sunburst", duration: 2, resolution: "720p", aspect_ratio: "9:16", generate_audio: false },
    { kind: "video", model: "gpt_image_2_5_flare", duration: 2, resolution: "720p", aspect_ratio: "9:16", generate_audio: false },
  ])("rejects unsupported model/kind combination %j", (input) => {
    const parsed = characterSettings.safeParse(input);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.message === "Model does not support this media kind")).toBe(true);
    }
  });

  it("still accepts valid image and video settings", () => {
    expect(characterSettings.safeParse({
      kind: "image", model: "openai/gpt-image-2.5-sunburst", aspect_ratio: "1:1", quality: "auto",
    }).success).toBe(true);
    expect(characterSettings.safeParse({
      kind: "video", model: "bytedance/seedance-2.5", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false,
    }).success).toBe(true);
    expect(characterSettings.safeParse({
      kind: "video", model: "runway/gen-4.5", duration: 4, resolution: "720p", aspect_ratio: "16:9", generate_audio: false,
    }).success).toBe(true);
  });
});
