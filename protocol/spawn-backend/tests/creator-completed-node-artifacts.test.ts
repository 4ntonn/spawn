import { describe, expect, it } from "vitest";
import { creatorNodeState } from "../../src/api/creatorPipelineSchemas";

describe("creatorNodeState completed artifacts", () => {
  it("accepts a completed node naming its artifact", () => {
    expect(
      creatorNodeState.safeParse({
        node_id: "gen_1",
        state: "completed",
        workflow_id: "wf_1",
        artifact_ids: ["art_1"],
      }).success,
    ).toBe(true);
  });

  it("rejects a completed node that produced no artifact", () => {
    expect(
      creatorNodeState.safeParse({
        node_id: "gen_1",
        state: "completed",
        workflow_id: "wf_1",
        artifact_ids: [],
      }).success,
    ).toBe(false);
  });
});
