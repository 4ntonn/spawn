import { describe, expect, it } from "vitest";
import { characterRequest } from "../../src/api/characterMediaSchemas";

function makePin(artifactId: string, sha256 = "a".repeat(64), ownerId = "owner-1") {
  return {
    artifact_id: artifactId,
    owner_id: ownerId,
    project_id: "proj-1",
    sha256,
    mime_type: "image/png" as const,
  };
}

const base = {
  kind: "video" as const,
  model: "bytedance/seedance-2.5",
  duration: 5,
  resolution: "720p",
  aspect_ratio: "16:9",
  generate_audio: false,
  prompt: "Character walking",
};

describe("characterRequest artifact pin consistency", () => {
  it("accepts the same artifact repeated with the same pin", () => {
    expect(
      characterRequest.safeParse({
        ...base,
        input_references: [
          { type: "image", role: "identity", artifact: makePin("art-1") },
          { type: "image", role: "style", artifact: makePin("art-1") },
        ],
      }).success,
    ).toBe(true);
    expect(
      characterRequest.safeParse({
        ...base,
        frame_images: [
          { frame_type: "first_frame", artifact: makePin("art-1") },
          { frame_type: "last_frame", artifact: makePin("art-1") },
        ],
      }).success,
    ).toBe(true);
  });

  it("rejects conflicting pins for the same artifact_id in input_references", () => {
    for (const conflicting of [
      makePin("art-1", "b".repeat(64)),
      makePin("art-1", "a".repeat(64), "owner-2"),
    ]) {
      const parsed = characterRequest.safeParse({
        ...base,
        input_references: [
          { type: "image", role: "identity", artifact: makePin("art-1") },
          { type: "image", role: "style", artifact: conflicting },
        ],
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["input_references"],
              message: "Conflicting pins for the same artifact_id",
            }),
          ]),
        );
      }
    }
  });

  it("rejects conflicting pins for the same artifact_id in frame_images", () => {
    const parsed = characterRequest.safeParse({
      ...base,
      frame_images: [
        { frame_type: "first_frame", artifact: makePin("art-1") },
        { frame_type: "last_frame", artifact: makePin("art-1", "b".repeat(64)) },
      ],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["frame_images"],
            message: "Conflicting pins for the same artifact_id",
          }),
        ]),
      );
    }
  });

  it("rejects conflicting pins for the same artifact_id across input_references and frame_images", () => {
    const parsed = characterRequest.safeParse({
      ...base,
      input_references: [
        { type: "image", role: "identity", artifact: makePin("art-1") },
      ],
      frame_images: [
        {
          frame_type: "first_frame",
          artifact: makePin("art-1", "b".repeat(64)),
        },
      ],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["frame_images"],
            message: "Conflicting pins for the same artifact_id",
          }),
        ]),
      );
    }
  });

  it("does not flag the same pin across input_references and frame_images as conflicting", () => {
    const parsed = characterRequest.safeParse({
      ...base,
      input_references: [
        { type: "image", role: "identity", artifact: makePin("art-1") },
      ],
      frame_images: [{ frame_type: "first_frame", artifact: makePin("art-1") }],
    });
    // Supplying both lists is still rejected by the pre-existing
    // "Choose references or keyframes" rule, but the identical pin must
    // not be reported as a conflicting pin.
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: "Choose references or keyframes",
          }),
        ]),
      );
      expect(
        parsed.error.issues.some(
          (issue) =>
            issue.message === "Conflicting pins for the same artifact_id",
        ),
      ).toBe(false);
    }
  });
});
