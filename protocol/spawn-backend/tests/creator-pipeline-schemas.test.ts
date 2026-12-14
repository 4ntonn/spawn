import { describe, expect, it } from "vitest";
import {
  creatorDefinition,
  creatorNodeState,
  creatorDefinitionRequiresV2,
  creatorPlanCommand,
  creatorProposal,
  creatorReview,
  creatorRun,
  type CreatorDefinition,
  type CreatorGenerationNode,
} from "../../src/api/creatorPipelineSchemas";

const digest = `sha256:${"a".repeat(64)}`;

const baseGenerationNode: CreatorGenerationNode = {
  node_id: "gen_1",
  kind: "generate_video",
  prompt: "A scenic sunrise",
  recipe_id: null,
  role_id: null,
  reference_artifact_id: null,
};

const baseDefinition: CreatorDefinition = {
  version: 1,
  name: "Creator flow",
  preset_id: null,
  sources: [],
  nodes: [baseGenerationNode],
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
  definition: baseDefinition,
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

describe("creatorPipelineSchemas guards", () => {
  it("rejects non-positive, fractional, and non-finite quote.expires_at in creatorProposal", () => {
    const makeProposal = (expires_at: number) => ({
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
        max_budget_micro_usd: "1000",
        per_call_maximum_micro_usd: "1000",
        expires_at,
        model_route_id: "route_1",
        pricing_revision: null,
      },
      definition: null,
      error: null,
    });
    expect(creatorProposal.safeParse(makeProposal(1_700_000_000_000)).success).toBe(true);
    for (const bad of [-1, 0, 1.5, NaN, Infinity, -Infinity]) {
      expect(creatorProposal.safeParse(makeProposal(bad)).success).toBe(false);
    }
  });

  it("rejects duplicate node_id entries in creatorReview.generations", () => {
    expect(creatorReview.safeParse(baseReview).success).toBe(true);
    const dup = {
      ...baseReview,
      generations: [baseReview.generations[0], baseReview.generations[0]],
    };
    expect(creatorReview.safeParse(dup).success).toBe(false);
  });

  it("rejects creatorReview missing a quote for a generate_video node or using an image request", () => {
    const missingQuote = {
      ...baseReview,
      total_micro_usd: "0",
      generations: [],
    };
    expect(creatorReview.safeParse(missingQuote).success).toBe(false);

    const imageRequest = {
      ...baseReview,
      generations: [
        {
          ...baseReview.generations[0],
          request: {
            kind: "image" as const,
            model: "recraft/recraft-v4",
            aspect_ratio: "1:1" as const,
            quality: "auto" as const,
            prompt: "wrong kind",
          },
        },
      ],
    };
    expect(creatorReview.safeParse(imageRequest).success).toBe(false);
  });

  it("rejects duplicate node_id entries in creatorRun.nodes", () => {
    const validRun = {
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
    expect(creatorRun.safeParse(validRun).success).toBe(true);
    const dupRun = {
      ...validRun,
      nodes: [
        { node_id: "gen_1", state: "waiting" },
        { node_id: "gen_1", state: "failed", error: "conflict" },
      ],
    };
    expect(creatorRun.safeParse(dupRun).success).toBe(false);
  });

  it("rejects a creatorReview generation quoting a different role than its definition node", () => {
    const definition: CreatorDefinition = {
      ...baseDefinition,
      nodes: [{ ...baseGenerationNode, role_id: "role_1" }],
    };
    const mismatched = {
      ...baseReview,
      definition,
      generations: [{ ...baseReview.generations[0], role_id: "role_2" }],
    };
    const result = creatorReview.safeParse(mismatched);
    expect(result.success).toBe(false);
    if (!result.success)
      expect(
        result.error.issues.some(
          (issue) =>
            issue.path.join(".") === "generations.0.role_id",
        ),
      ).toBe(true);
    // The named role itself, and a planner-assigned role for a null
    // definition role (baseReview), both still parse.
    expect(
      creatorReview.safeParse({
        ...mismatched,
        generations: [{ ...baseReview.generations[0], role_id: "role_1" }],
      }).success,
    ).toBe(true);
    expect(creatorReview.safeParse(baseReview).success).toBe(true);
  });

  it("creatorDefinitionRequiresV2 treats explicit input_mode: undefined as non-v2", () => {
    const withUndefined: CreatorDefinition = {
      ...baseDefinition,
      nodes: [{ ...baseGenerationNode, input_mode: undefined }],
    };
    expect(creatorDefinitionRequiresV2(withUndefined)).toBe(false);
    const withText: CreatorDefinition = {
      ...baseDefinition,
      nodes: [{ ...baseGenerationNode, input_mode: "text" }],
    };
    expect(creatorDefinitionRequiresV2(withText)).toBe(true);
  });

  it("rejects blank-rendering-only definition names, caption text, proposal instructions, and plan prompts", () => {
    const blank = "\u2800";
    const clipNode = (text: string) => ({
      node_id: "clip_1",
      kind: "render_clip" as const,
      source: { kind: "node" as const, node_id: "gen_1" },
      in_ms: 0,
      out_ms: 4000,
      aspect: "16:9" as const,
      crop: { x: 0, y: 0, width: 1, height: 1 },
      captions: [{ from_ms: 0, to_ms: 1000, text }],
      audio: "muted" as const,
    });
    const blankCaptionDef: CreatorDefinition = {
      ...baseDefinition,
      nodes: [baseGenerationNode, clipNode(blank)],
    };
    const legitCaptionDef: CreatorDefinition = {
      ...baseDefinition,
      name: "Launch \u2800flow",
      nodes: [baseGenerationNode, clipNode("Hello \u2800world")],
    };
    expect(creatorDefinition.safeParse({ ...baseDefinition, name: blank }).success).toBe(false);
    expect(creatorDefinition.safeParse(blankCaptionDef).success).toBe(false);
    expect(creatorDefinition.safeParse(legitCaptionDef).success).toBe(true);
    const proposal = {
      proposal_id: "prop_1",
      instruction: blank,
      pipeline_id: "pipe_1",
      room_id: "room_1",
      source_revision: 1,
      source_hash: digest,
      capability_hash: digest,
      coordinator_revision: 1,
      phase: "ready",
      quote_hash: digest,
      quote: {
        max_budget_micro_usd: "1000",
        per_call_maximum_micro_usd: "1000",
        expires_at: 1_700_000_000_000,
        model_route_id: "route_1",
        pricing_revision: null,
      },
      definition: null,
      error: null,
    };
    expect(creatorProposal.safeParse(proposal).success).toBe(false);
    expect(
      creatorProposal.safeParse({ ...proposal, instruction: "Generate a teaser clip" }).success,
    ).toBe(true);
    expect(
      creatorPlanCommand.safeParse({ expected_revision: 1, prompt: blank }).success,
    ).toBe(false);
    expect(
      creatorPlanCommand.safeParse({ expected_revision: 1, prompt: "Plan the teaser" }).success,
    ).toBe(true);
  });
  it("rejects a failed creator node with a blank-rendering error", () => {
    for (const error of ["", " ", "\u200b", "\u2800"]) {
      expect(
        creatorNodeState.safeParse({ node_id: "gen_1", state: "failed", error })
          .success,
      ).toBe(false);
    }
    expect(
      creatorNodeState.safeParse({
        node_id: "gen_1",
        state: "failed",
        error: "conflict",
      }).success,
    ).toBe(true);
  });

});
