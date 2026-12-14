import { describe, expect, it } from "vitest";
import {
  contentWorkflowEntry,
  contentWorkflowEvaluation,
  contentWorkflowSource,
  storedContentWorkflowEntry,
  storedContentWorkflowEvaluation,
} from "../../../src/api/contentWorkflowSchemas";
const digest = `sha256:${"a".repeat(64)}`;
const baseEntry = {
  record_version: 1 as const,
  workflow_id: "wf_1",
  room_id: "room_1",
  name: "Launch flow",
  summary: "Short promo flow",
  tags: ["promo"],
  definition: {
    version: 1 as const,
    name: "Launch flow",
    preset_id: null,
    sources: [],
    nodes: [
      {
        node_id: "gen_1",
        kind: "generate_video" as const,
        prompt: "Sunrise over skyline",
        recipe_id: null,
        role_id: null,
        reference_artifact_id: null,
      },
      {
        node_id: "clip_1",
        kind: "render_clip" as const,
        source: { kind: "node" as const, node_id: "gen_1" },
        in_ms: 0,
        out_ms: 5000,
        aspect: "16:9" as const,
        crop: { x: 0, y: 0, width: 1, height: 1 },
        captions: [],
        audio: "source" as const,
      },
    ],
  },
  definition_hash: digest,
  source: {
    run_id: "run_1",
    pipeline_id: "pipe_1",
    run_revision: 1,
    review_id: "rev_1",
    review_hash: digest,
    run_updated_at: "2026-12-01T00:00:00.000Z",
    outputs: [
      {
        node_id: "gen_1",
        kind: "generated_artifacts" as const,
        artifact_ids: ["art_1"],
      },
      {
        node_id: "clip_1",
        kind: "browser_reported_local" as const,
        sha256: digest,
      },
    ],
  },
  created_at: "2026-12-01T00:00:00.000Z",
};
const baseEvaluation = {
  evaluation_id: "eval_1",
  workflow_id: "wf_1",
  room_id: "room_1",
  run_id: "run_1",
  run_revision: 1,
  definition_hash: digest,
  rubric_version: "content-quality-v1" as const,
  scores: {
    brief_adherence: 4,
    visual_quality: 4,
    continuity: 4,
    technical_delivery: 4,
    reusability: 4,
  },
  notes: "Matches brief",
  result: "manual_pass" as const,
  reviewer: { kind: "owner" as const, owner_id: "owner_1" },
  evidence_class: "server_recorded_run_with_manual_review" as const,
  source: baseEntry.source,
  created_at: "2026-12-01T00:00:00.000Z",
};
const badTimestamps = [
  "",
  "not-a-date",
  "2026-13-01T00:00:00Z",
  "2026-12-01",
  "2026-12-01T00:00:00",
];
describe("content workflow fresh timestamps", () => {
  it("accepts ISO datetimes with Z or an offset on fresh records", () => {
    expect(contentWorkflowEntry.safeParse(baseEntry).success).toBe(true);
    expect(contentWorkflowEvaluation.safeParse(baseEvaluation).success).toBe(
      true,
    );
    expect(
      contentWorkflowEntry.safeParse({
        ...baseEntry,
        created_at: "2026-12-01T07:00:00+07:00",
        source: {
          ...baseEntry.source,
          run_updated_at: "2026-12-01T07:00:00+07:00",
        },
      }).success,
    ).toBe(true);
  });
  it("rejects non-ISO created_at and run_updated_at on fresh records", () => {
    for (const bad of badTimestamps) {
      expect(
        contentWorkflowEntry.safeParse({ ...baseEntry, created_at: bad })
          .success,
        bad,
      ).toBe(false);
      expect(
        contentWorkflowEntry.safeParse({
          ...baseEntry,
          source: { ...baseEntry.source, run_updated_at: bad },
        }).success,
        bad,
      ).toBe(false);
      expect(
        contentWorkflowEvaluation.safeParse({
          ...baseEvaluation,
          created_at: bad,
        }).success,
        bad,
      ).toBe(false);
      expect(
        contentWorkflowSource.safeParse({
          ...baseEntry.source,
          run_updated_at: bad,
        }).success,
        bad,
      ).toBe(false);
    }
  });
  it("keeps stored records with legacy timestamps readable", () => {
    expect(
      storedContentWorkflowEntry.safeParse({
        ...baseEntry,
        created_at: "legacy",
        source: { ...baseEntry.source, run_updated_at: "legacy" },
      }).success,
    ).toBe(true);
    expect(
      storedContentWorkflowEvaluation.safeParse({
        ...baseEvaluation,
        created_at: "legacy",
        source: { ...baseEvaluation.source, run_updated_at: "legacy" },
      }).success,
    ).toBe(true);
  });
});
