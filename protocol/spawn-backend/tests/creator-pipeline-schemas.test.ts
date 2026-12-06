import { describe, expect, it } from "vitest";
import {
  creatorDefinitionRequiresV2,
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
});
