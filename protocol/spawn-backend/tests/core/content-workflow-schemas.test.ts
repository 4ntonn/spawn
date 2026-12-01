import { describe, expect, it } from "vitest";
import {
  contentWorkflowCatalog,
  contentWorkflowEvaluation,
  contentWorkflowOutput,
  contentWorkflowSource,
  type ContentWorkflowEvaluation,
} from "../../../src/api/contentWorkflowSchemas";
import { getContentWorkflowCatalog } from "../../src/core/content-workflow-catalog";

const digest = `sha256:${"a".repeat(64)}`;

function baseEvaluation(): ContentWorkflowEvaluation {
  return {
    evaluation_id: "eval-1",
    workflow_id: "workflow-1",
    room_id: "room-1",
    run_id: "run-1",
    run_revision: 2,
    definition_hash: digest,
    rubric_version: "content-quality-v1",
    scores: {
      brief_adherence: 4,
      visual_quality: 4,
      continuity: 4,
      technical_delivery: 4,
      reusability: 4,
    },
    notes: "Meets the brief.",
    result: "manual_pass",
    reviewer: { kind: "owner", owner_id: "owner-1" },
    evidence_class: "server_recorded_run_with_manual_review",
    source: {
      run_id: "run-1",
      pipeline_id: "pipeline-1",
      run_revision: 2,
      review_id: "review-1",
      review_hash: digest,
      run_updated_at: "2026-12-01T00:00:00.000Z",
      outputs: [
        {
          node_id: "node-1",
          kind: "generated_artifacts",
          artifact_ids: ["artifact-1", "artifact-2"],
        },
      ],
    },
    created_at: "2026-12-01T00:00:00.000Z",
  };
}

describe("contentWorkflowSchemas invariants", () => {
  it("rejects contentWorkflowEvaluation when run_id or run_revision disagrees with source", () => {
    const valid = baseEvaluation();
    expect(contentWorkflowEvaluation.safeParse(valid).success).toBe(true);

    expect(
      contentWorkflowEvaluation.safeParse({
        ...valid,
        source: { ...valid.source, run_id: "run-other" },
      }).success,
    ).toBe(false);

    expect(
      contentWorkflowEvaluation.safeParse({
        ...valid,
        source: { ...valid.source, run_revision: 99 },
      }).success,
    ).toBe(false);
  });

  it("rejects empty-userinfo '@' HTTPS URLs in contentWorkflowCatalog provider sources", () => {
    const base = getContentWorkflowCatalog();
    expect(contentWorkflowCatalog.safeParse(base).success).toBe(true);

    for (const badUrl of [
      "https://@example.com/docs",
      "https://:@example.com/docs",
      "https:@example.com/docs",
      "https:/@example.com/docs",
      "https:\\\\@example.com/docs",
      "https://\\\\@example.com/docs",
    ]) {
      const candidate = structuredClone(base);
      candidate.providers[0]!.sources[0]!.url = badUrl;
      expect(contentWorkflowCatalog.safeParse(candidate).success, badUrl).toBe(
        false,
      );
    }

    const validAtInPath = structuredClone(base);
    validAtInPath.providers[0]!.sources[0]!.url =
      "https://example.com/docs/@scope/pkg?q=a@b#c@d";
    expect(contentWorkflowCatalog.safeParse(validAtInPath).success).toBe(true);
  });

  it("rejects duplicate artifact_ids in outputs and duplicate node_ids in source outputs", () => {
    expect(
      contentWorkflowOutput.safeParse({
        node_id: "node-1",
        kind: "generated_artifacts",
        artifact_ids: ["artifact-1", "artifact-1"],
      }).success,
    ).toBe(false);

    const validSource = baseEvaluation().source;
    expect(contentWorkflowSource.safeParse(validSource).success).toBe(true);
    expect(
      contentWorkflowSource.safeParse({
        ...validSource,
        outputs: [
          { node_id: "node-1", kind: "browser_reported_local", sha256: digest },
          { node_id: "node-1", kind: "browser_reported_local", sha256: digest },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate native_presets, provider IDs, and module IDs in contentWorkflowCatalog", () => {
    const dupPreset = getContentWorkflowCatalog();
    dupPreset.native_presets = ["clip-one", "clip-one"];
    expect(contentWorkflowCatalog.safeParse(dupPreset).success).toBe(false);

    const dupProvider = getContentWorkflowCatalog();
    dupProvider.providers.push(structuredClone(dupProvider.providers[0]!));
    expect(contentWorkflowCatalog.safeParse(dupProvider).success).toBe(false);

    const dupModule = getContentWorkflowCatalog();
    dupModule.modules.push(structuredClone(dupModule.modules[0]!));
    expect(contentWorkflowCatalog.safeParse(dupModule).success).toBe(false);
  });
});
