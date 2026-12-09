import { describe, expect, it } from "vitest";
import { creatorRun } from "../../src/api/creatorPipelineSchemas";

const digest = `sha256:${"a".repeat(64)}`;

const genNode = (node_id: string) => ({
  node_id,
  kind: "generate_video" as const,
  prompt: "A scenic sunrise",
  recipe_id: null,
  role_id: null,
  reference_artifact_id: null,
});

const generation = (node_id: string) => ({
  node_id,
  role_id: "role_1",
  request: {
    kind: "video" as const,
    prompt: "A scenic sunrise",
    model: "vendor/video-model",
    duration: 5,
    resolution: "720p" as const,
    aspect_ratio: "16:9" as const,
    generate_audio: false,
  },
  upper_bound_micro_usd: "1000",
  input_artifact_ids: [],
});

const definition = {
  version: 1 as const,
  name: "Creator flow",
  preset_id: null,
  sources: [],
  nodes: [genNode("gen_1"), genNode("gen_2")],
};

const review = {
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
  definition,
  total_micro_usd: "2000",
  generations: [generation("gen_1"), generation("gen_2")],
};

const run = {
  run_id: "run_1",
  pipeline_id: "pipe_1",
  room_id: "room_1",
  revision: 1,
  review,
  shared_budget_id: null,
  state: "running" as const,
  nodes: [
    { node_id: "gen_1", state: "completed" as const, workflow_id: "wf_1", artifact_ids: ["art_1"] },
    { node_id: "gen_2", state: "completed" as const, workflow_id: "wf_1", artifact_ids: ["art_2"] },
  ],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

describe("creatorRun completed artifact uniqueness across nodes", () => {
  it("accepts two completed nodes with distinct artifact ids", () => {
    expect(creatorRun.safeParse(run).success).toBe(true);
  });

  it("rejects two completed nodes claiming the same artifact id", () => {
    const parsed = creatorRun.safeParse({
      ...run,
      nodes: [
        { node_id: "gen_1", state: "completed" as const, workflow_id: "wf_1", artifact_ids: ["art_1"] },
        { node_id: "gen_2", state: "completed" as const, workflow_id: "wf_1", artifact_ids: ["art_1"] },
      ],
    });
    expect(parsed.success).toBe(false);
  });
});
