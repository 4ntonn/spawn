import { describe, expect, it } from "vitest";
import { characterRequest } from "../../src/api/characterMediaSchemas";

function makePin(artifactId: string) {
  return {
    artifact_id: artifactId,
    owner_id: "owner-1",
    project_id: "proj-1",
    sha256: "a".repeat(64),
    mime_type: "image/png" as const,
  };
}

describe("characterRequest input_references uniqueness", () => {
  it("accepts distinct input_references for image and video requests", () => {
    const img = characterRequest.safeParse({
      kind: "image",
      model: "openai/gpt-image-2.5-flare",
      aspect_ratio: "1:1",
      quality: "medium",
      prompt: "Character portrait",
      input_references: [
        { type: "image", role: "identity", artifact: makePin("art-1") },
        { type: "image", role: "identity", artifact: makePin("art-2") },
      ],
    });
    expect(img.success).toBe(true);

    const vid = characterRequest.safeParse({
      kind: "video",
      model: "bytedance/seedance-2.5",
      duration: 5,
      resolution: "720p",
      aspect_ratio: "16:9",
      generate_audio: false,
      prompt: "Character walking",
      input_references: [
        { type: "image", role: "identity", artifact: makePin("art-1") },
        { type: "image", role: "style", artifact: makePin("art-1") },
      ],
    });
    expect(vid.success).toBe(true);
  });

  it("rejects duplicate input_references in image requests", () => {
    const parsed = characterRequest.safeParse({
      kind: "image",
      model: "openai/gpt-image-2.5-flare",
      aspect_ratio: "1:1",
      quality: "medium",
      prompt: "Character portrait",
      input_references: [
        { type: "image", role: "identity", artifact: makePin("art-1") },
        { type: "image", role: "identity", artifact: makePin("art-1") },
      ],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["input_references"],
            message: "Duplicate input reference artifact",
          }),
        ]),
      );
    }
  });

  it("rejects duplicate (type, role, artifact_id) input_references in video requests", () => {
    const parsed = characterRequest.safeParse({
      kind: "video",
      model: "bytedance/seedance-2.5",
      duration: 5,
      resolution: "720p",
      aspect_ratio: "16:9",
      generate_audio: false,
      prompt: "Character walking",
      input_references: [
        { type: "image", role: "identity", artifact: makePin("art-1") },
        { type: "image", role: "identity", artifact: makePin("art-1") },
      ],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["input_references"],
            message: "Duplicate input reference artifact",
          }),
        ]),
      );
    }
  });
});
