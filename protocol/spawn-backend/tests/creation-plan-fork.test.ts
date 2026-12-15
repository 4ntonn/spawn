import { describe, expect, it } from "vitest";
import {
  creationDraftDigest,
  forkCreationDraft,
} from "../../src/features/creation/creationPlan.ts";

const agent = (key: string) => ({
  key,
  input: {
    name: key,
    model_route_id: "route-1",
    system_instructions: "Do the work.",
    backstory: "",
    visibility: "private" as const,
  },
});

describe("forkCreationDraft", () => {
  it("preserves a trading room's token_identity instead of dropping it", () => {
    const draft = {
      schema_version: "spawn.creation-draft.v1" as const,
      draft_id: "source-draft",
      revision: 1,
      agents: [agent("researcher-1"), agent("reviewer-1")],
      rooms: [
        {
          key: "market-room",
          input: {
            kind: "trading" as const,
            name: "Market room",
            description: "",
            visibility: "private" as const,
            brief: "Paper trading only.",
            config: {
              kind: "trading" as const,
              mode: "paper" as const,
              preset: "index_allocation_v1" as const,
            },
            token_identity: { name: "Market Token", symbol: "MKT" },
          },
          roles: [
            { role: "researcher" as const, agent_key: "researcher-1" },
            { role: "reviewer" as const, agent_key: "reviewer-1" },
          ],
        },
      ],
      lineage: [],
    };
    const forked = forkCreationDraft(
      draft,
      {
        source_id: "source-draft",
        source_version: 1,
        source_digest: creationDraftDigest(draft),
        license: "Apache-2.0",
        attribution: "fixture",
        destination_scope: "destination-scope",
      },
      { draft_id: "forked-draft", scope: "destination-scope" },
      {
        agent_keys: ["researcher-1", "reviewer-1"],
        room_keys: ["market-room"],
      },
    );
    expect(forked.rooms[0]?.input.token_identity).toEqual({
      name: "Market Token",
      symbol: "MKT",
    });
  });
});
