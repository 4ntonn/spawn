import { describe, expect, it } from "vitest";
import {
  creatorProposal,
  creatorReview,
  creatorRun,
  type CreatorDefinition,
  type CreatorGenerationNode,
} from "../../src/api/creatorPipelineSchemas";

const digest = `sha256:${"a".repeat(64)}`;

const genNode: CreatorGenerationNode = {
  node_id: "gen_1",
  kind: "generate_video",
  prompt: "A scenic sunrise",
  recipe_id: null,
  role_id: null,
  reference_artifact_id: null,
};

const baseDef: CreatorDefinition = {
  version: 1,
  name: "Creator flow",
  preset_id: null,
  sources: [],
  nodes: [genNode],
};

const baseReview = {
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
  definition: baseDef,
  total_micro_usd: "1000",
  generations: [
    {
      node_id: "gen_1",
      role_id: "role_1",
      request: {
        kind: "video",
        prompt: "A scenic sunrise",
        model: "vendor/video-model",
        duration: 5,
        resolution: "720p",
        aspect_ratio: "16:9",
        generate_audio: false,
      },
      upper_bound_micro_usd: "1000",
      input_artifact_ids: [],
    },
  ],
};

const baseRun = {
  run_id: "run_1",
  pipeline_id: "pipe_1",
  room_id: "room_1",
  revision: 1,
  review: baseReview,
  shared_budget_id: null,
  state: "running",
  nodes: [{ node_id: "gen_1", state: "waiting" }],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

describe("creatorPipelineSchemas cross-field guards", () => {
  it("rejects creatorRun missing a definition node's state", () => {
    const clipNode = {
      node_id: "clip_1",
      kind: "render_clip",
      source: { kind: "node", node_id: "gen_1" },
      in_ms: 0,
      out_ms: 2000,
      aspect: "9:16",
      crop: { x: 0, y: 0, width: 1, height: 1 },
      captions: [],
      audio: "source",
    } as const;
    const twoNodeReview = {
      ...baseReview,
      definition: { ...baseDef, nodes: [genNode, clipNode] },
    };
    const missing = creatorRun.safeParse({ ...baseRun, review: twoNodeReview });
    expect(missing.success).toBe(false);
    if (!missing.success) {
      expect(missing.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["nodes"],
            message: "Run must carry a state for every definition node",
          }),
        ]),
      );
    }
    expect(
      creatorRun.safeParse({
        ...baseRun,
        review: twoNodeReview,
        nodes: [
          { node_id: "gen_1", state: "waiting" },
          { node_id: "clip_1", state: "waiting" },
        ],
      }).success,
    ).toBe(true);
  });
  it("rejects creatorReview with dangling generation node_id, under-reported total_micro_usd, or duplicate input_artifact_ids", () => {
    expect(creatorReview.safeParse(baseReview).success).toBe(true);
    const badGen = creatorReview.safeParse({
      ...baseReview,
      generations: [{ ...baseReview.generations[0], node_id: "gen_missing" }],
    });
    expect(badGen.success).toBe(false);
    if (!badGen.success) {
      expect(badGen.error.issues[0]?.path).toEqual(["generations", 0, "node_id"]);
    }

    const badTotal = creatorReview.safeParse({
      ...baseReview,
      total_micro_usd: "500",
    });
    expect(badTotal.success).toBe(false);
    if (!badTotal.success) {
      expect(badTotal.error.issues[0]?.path).toEqual(["total_micro_usd"]);
    }
    expect(
      creatorReview.safeParse({
        ...baseReview,
        generations: [{ ...baseReview.generations[0], input_artifact_ids: ["art_1", "art_1"] }],
      }).success,
    ).toBe(false);
  });

  it("rejects creatorRun with mismatched pipeline/room IDs, unknown node_id, or duplicate completed artifact_ids", () => {
    expect(creatorRun.safeParse(baseRun).success).toBe(true);
    const badPipe = creatorRun.safeParse({ ...baseRun, pipeline_id: "pipe_other" });
    expect(badPipe.success).toBe(false);
    if (!badPipe.success) {
      expect(badPipe.error.issues[0]?.path).toEqual(["pipeline_id"]);
    }

    const badRoom = creatorRun.safeParse({ ...baseRun, room_id: "room_other" });
    expect(badRoom.success).toBe(false);
    if (!badRoom.success) {
      expect(badRoom.error.issues[0]?.path).toEqual(["room_id"]);
    }

    const badNode = creatorRun.safeParse({
      ...baseRun,
      nodes: [{ node_id: "unknown_node", state: "waiting" }],
    });
    expect(badNode.success).toBe(false);
    if (!badNode.success) {
      expect(badNode.error.issues[0]?.path).toEqual(["nodes", 0, "node_id"]);
    }
    expect(
      creatorRun.safeParse({
        ...baseRun,
        nodes: [
          {
            node_id: "gen_1",
            state: "completed",
            workflow_id: "wf_1",
            artifact_ids: ["art_1", "art_1"],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects creatorProposal where per_call_maximum_micro_usd exceeds max_budget_micro_usd", () => {
    const proposal = {
      proposal_id: "prop_1",
      instruction: "Generate a teaser clip",
      pipeline_id: "pipe_1",
      room_id: "room_1",
      source_revision: 1,
      source_hash: digest,
      capability_hash: digest,
      coordinator_revision: 1,
      phase: "ready",
      quote_hash: digest,
      quote: {
        max_budget_micro_usd: "500",
        per_call_maximum_micro_usd: "1000",
        expires_at: 1_700_000_000_000,
        model_route_id: "route_1",
        pricing_revision: null,
      },
      definition: null,
      error: null,
    };
    const res = creatorProposal.safeParse(proposal);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues[0]?.path).toEqual(["quote", "per_call_maximum_micro_usd"]);
    }
  });

  it("returns success: false without throwing on malformed amount strings", () => {
    expect(creatorReview.safeParse({ ...baseReview, total_micro_usd: "abc" }).success).toBe(false);
    expect(creatorReview.safeParse({ ...baseReview, total_micro_usd: "1.5" }).success).toBe(false);
    expect(
      creatorReview.safeParse({
        ...baseReview,
        generations: [{ ...baseReview.generations[0], upper_bound_micro_usd: "x" }],
      }).success,
    ).toBe(false);

    const proposal = {
      proposal_id: "prop_1",
      instruction: "Generate a teaser clip",
      pipeline_id: "pipe_1",
      room_id: "room_1",
      source_revision: 1,
      source_hash: digest,
      capability_hash: digest,
      coordinator_revision: 1,
      phase: "ready",
      quote_hash: digest,
      quote: {
        max_budget_micro_usd: "1.5",
        per_call_maximum_micro_usd: "100",
        expires_at: 1_700_000_000_000,
        model_route_id: "route_1",
        pricing_revision: null,
      },
      definition: null,
      error: null,
    };
    expect(creatorProposal.safeParse(proposal).success).toBe(false);
    expect(
      creatorProposal.safeParse({
        ...proposal,
        quote: { ...proposal.quote, max_budget_micro_usd: "1000", per_call_maximum_micro_usd: "abc" },
      }).success,
    ).toBe(false);
  });

  it("rejects creatorRun node states that do not match the definition node kind", () => {
    const clipDef: CreatorDefinition = {
      ...baseDef,
      nodes: [
        genNode,
        {
          node_id: "clip_1",
          kind: "render_clip",
          source: { kind: "node", node_id: "gen_1" },
          in_ms: 0,
          out_ms: 4000,
          aspect: "16:9",
          crop: { x: 0, y: 0, width: 1, height: 1 },
          captions: [],
          audio: "muted",
        },
      ],
    };
    const clipRun = {
      ...baseRun,
      review: { ...baseReview, definition: clipDef },
    };

    // Valid matching states
    expect(
      creatorRun.safeParse({
        ...clipRun,
        nodes: [
          { node_id: "gen_1", state: "completed", workflow_id: "wf_1", artifact_ids: ["art_1"] },
          { node_id: "clip_1", state: "awaiting_local_export" },
        ],
      }).success,
    ).toBe(true);

    // generate_video node in clip-only state
    const genWithLocal = creatorRun.safeParse({
      ...clipRun,
      nodes: [
        { node_id: "gen_1", state: "awaiting_local_export" },
        { node_id: "clip_1", state: "waiting" },
      ],
    });
    expect(genWithLocal.success).toBe(false);
    if (!genWithLocal.success) {
      expect(genWithLocal.error.issues[0]?.path).toEqual(["nodes", 0, "state"]);
    }

    // render_clip node in generation-only state
    const clipWithCompleted = creatorRun.safeParse({
      ...clipRun,
      nodes: [
        { node_id: "clip_1", state: "completed", workflow_id: "wf_1", artifact_ids: ["art_1"] },
        { node_id: "gen_1", state: "waiting" },
      ],
    });
    expect(clipWithCompleted.success).toBe(false);
    if (!clipWithCompleted.success) {
      expect(clipWithCompleted.error.issues[0]?.path).toEqual(["nodes", 0, "state"]);
    }
  });
});
