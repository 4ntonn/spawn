import { describe, expect, it } from "vitest";
import {
  contentWorkflowEvaluation,
  storedContentWorkflowEvaluation,
} from "../../../src/api/contentWorkflowSchemas";

const HASH = `sha256:${"a".repeat(64)}`;

function makeEvaluation(ownerId: string) {
  return {
    evaluation_id: "eval_1",
    workflow_id: "wf_1",
    room_id: "room_1",
    run_id: "run_1",
    run_revision: 1,
    definition_hash: HASH,
    rubric_version: "content-quality-v1" as const,
    scores: {
      brief_adherence: 4,
      visual_quality: 4,
      continuity: 3,
      technical_delivery: 4,
      reusability: 3,
    },
    notes: "Clear framing and pacing",
    result: "manual_pass" as const,
    reviewer: { kind: "owner" as const, owner_id: ownerId },
    evidence_class: "server_recorded_run_with_manual_review" as const,
    source: {
      run_id: "run_1",
      pipeline_id: "pipe_1",
      run_revision: 1,
      review_id: "rev_1",
      review_hash: HASH,
      run_updated_at: "2026-12-12T00:00:00.000Z",
      outputs: [
        {
          node_id: "node_1",
          kind: "browser_reported_local" as const,
          sha256: HASH,
        },
      ],
    },
    created_at: "2026-12-12T00:00:00.000Z",
  };
}

describe("contentWorkflow evaluation reviewer owner_id visible-text validation", () => {
  it("rejects a blank-rendering-only owner_id on a fresh evaluation, at its own path", () => {
    for (const blank of [
      "\u200b",
      "\u2800",
      "\u0085",
      "\u0007",
      "\u{fff9}",
      "\u{13430}",
      "\u3164\u200c",
    ]) {
      const parsed = contentWorkflowEvaluation.safeParse(makeEvaluation(blank));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.map((i) => i.path)).toContainEqual([
          "reviewer",
          "owner_id",
        ]);
      }
    }
  });

  it("accepts a visible owner_id (trim kept, 200 cap kept)", () => {
    const parsed = contentWorkflowEvaluation.safeParse(
      makeEvaluation("  owner_1  "),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.reviewer.owner_id).toBe("owner_1");
    expect(
      contentWorkflowEvaluation.safeParse(makeEvaluation("o".repeat(200)))
        .success,
    ).toBe(true);
    expect(
      contentWorkflowEvaluation.safeParse(makeEvaluation("o".repeat(201)))
        .success,
    ).toBe(false);
  });

  it("keeps storedContentWorkflowEvaluation compatible with a historically stored blank-rendering owner_id", () => {
    const parsed = storedContentWorkflowEvaluation.safeParse(
      makeEvaluation("\u2800"),
    );
    expect(parsed.success).toBe(true);
  });
});
