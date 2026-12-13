import { describe, expect, it } from "vitest";
import { creatorReview } from "../../src/api/creatorPipelineSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const pin = {
  artifact_id: "art_9",
  owner_id: "owner_1",
  project_id: "proj_1",
  sha256: "a".repeat(64),
  mime_type: "image/png" as const,
};

function makeReview(inputArtifactIds: string[]) {
  return {
    review_id: "rev_1",
    review_hash: digest,
    pipeline_id: "pipe_1",
    room_id: "room_1",
    draft_revision: 1,
    definition_hash: digest,
    room_revision: 1,
    capability_hash: digest,
    authority_hash: digest,
    expires_at: 1_700_000_000_000,
    definition: {
      version: 1 as const,
      name: "Creator flow",
      preset_id: null,
      sources: [],
      nodes: [
        {
          node_id: "gen_1",
          kind: "generate_video" as const,
          prompt: "A scenic sunrise",
          recipe_id: null,
          role_id: null,
          reference_artifact_id: "art_ref",
        },
      ],
    },
    total_micro_usd: "1000",
    generations: [
      {
        node_id: "gen_1",
        role_id: "role_1",
        request: {
          kind: "video" as const,
          prompt: "A scenic sunrise",
          model: "vendor/video-model",
          duration: 5,
          resolution: "720p" as const,
          aspect_ratio: "16:9" as const,
          generate_audio: false,
          frame_images: [
            { frame_type: "first_frame" as const, artifact: pin },
          ],
        },
        upper_bound_micro_usd: "1000",
        input_artifact_ids: inputArtifactIds,
      },
    ],
  };
}

describe("creatorReview declared generation inputs", () => {
  it("accepts a review whose declared inputs cover the node reference and pinned keyframe", () => {
    expect(
      creatorReview.safeParse(makeReview(["art_ref", "art_9"])).success,
    ).toBe(true);
  });

  it("rejects a review that consumes artifacts it does not declare as inputs", () => {
    const parsed = creatorReview.safeParse(makeReview([]));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["generations", 0, "input_artifact_ids"],
            message:
              "Generation input_artifact_ids must include every reference artifact it consumes",
          }),
        ]),
      );
    }
    // Declaring only one of the two consumed artifacts is still refused.
    expect(creatorReview.safeParse(makeReview(["art_ref"])).success).toBe(false);
    expect(creatorReview.safeParse(makeReview(["art_9"])).success).toBe(false);
  });
});
