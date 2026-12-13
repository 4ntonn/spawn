import { describe, expect, it } from "vitest";
import {
  comfyGraphInspection,
  contentWorkflowEntry,
  contentWorkflowEvaluation,
  contentWorkflowSaveCommand,
  storedContentWorkflowEntry,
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

const baseInspection = {
  inspection_version: "comfy-inspection-v1" as const,
  format: "comfy-api" as const,
  structurally_valid: true,
  execution_status: "not_admitted" as const,
  node_count: 1,
  link_count: 1,
  signature_snapshot: "ComfyUI@test",
  classes: [
    {
      class_type: "SaveImage",
      node_count: 1,
      dependency_status: "unverified" as const,
      output_count: 1,
    },
  ],
  issues: [],
  limitations: ["Offline inspection only."],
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

describe("contentWorkflowSchemas entry, inspection, and reviewer guards", () => {
  it("rejects contentWorkflowEntry when source.outputs references unknown or mismatched definition node kinds", () => {
    expect(contentWorkflowEntry.safeParse(baseEntry).success).toBe(true);

    const unknownNode = contentWorkflowEntry.safeParse({
      ...baseEntry,
      source: {
        ...baseEntry.source,
        outputs: [
          {
            node_id: "missing_node",
            kind: "generated_artifacts",
            artifact_ids: ["art_1"],
          },
        ],
      },
    });
    expect(unknownNode.success).toBe(false);
    if (!unknownNode.success) {
      expect(unknownNode.error.issues[0]?.path).toEqual([
        "source",
        "outputs",
        0,
        "node_id",
      ]);
    }

    const wrongKind = contentWorkflowEntry.safeParse({
      ...baseEntry,
      source: {
        ...baseEntry.source,
        outputs: [
          {
            node_id: "gen_1",
            kind: "browser_reported_local",
            sha256: digest,
          },
        ],
      },
    });
    expect(wrongKind.success).toBe(false);
    if (!wrongKind.success) {
      expect(wrongKind.error.issues[0]?.path).toEqual([
        "source",
        "outputs",
        0,
        "kind",
      ]);
    }
  });

  it("rejects comfyGraphInspection with error issues while structurally_valid=true, duplicate class_type, or class node_count exceeding node_count", () => {
    expect(comfyGraphInspection.safeParse(baseInspection).success).toBe(true);

    const validWithError = comfyGraphInspection.safeParse({
      ...baseInspection,
      structurally_valid: true,
      issues: [
        {
          severity: "error",
          code: "GRAPH_CYCLE",
          message: "Cycle detected",
        },
      ],
    });
    expect(validWithError.success).toBe(false);
    if (!validWithError.success) {
      expect(validWithError.error.issues[0]?.path).toEqual([
        "structurally_valid",
      ]);
    }

    const invalidNoError = comfyGraphInspection.safeParse({
      ...baseInspection,
      structurally_valid: false,
      issues: [],
    });
    expect(invalidNoError.success).toBe(false);
    if (!invalidNoError.success) {
      expect(invalidNoError.error.issues[0]?.path).toEqual([
        "structurally_valid",
      ]);
    }
    const invalidWarningOnly = comfyGraphInspection.safeParse({
      ...baseInspection,
      structurally_valid: false,
      issues: [
        {
          severity: "warning",
          code: "GRAPH_CYCLE",
          message: "Cycle detected",
        },
      ],
    });
    expect(invalidWarningOnly.success).toBe(false);
    const invalidWithError = comfyGraphInspection.safeParse({
      ...baseInspection,
      structurally_valid: false,
      issues: [
        {
          severity: "error",
          code: "GRAPH_CYCLE",
          message: "Cycle detected",
        },
      ],
    });
    expect(invalidWithError.success).toBe(true);
    const dupClass = comfyGraphInspection.safeParse({
      ...baseInspection,
      classes: [baseInspection.classes[0], baseInspection.classes[0]],
    });
    expect(dupClass.success).toBe(false);
    if (!dupClass.success) {
      expect(dupClass.error.issues[0]?.path).toEqual([
        "classes",
        1,
        "class_type",
      ]);
    }

    const tooManyNodes = comfyGraphInspection.safeParse({
      ...baseInspection,
      node_count: 1,
      classes: [{ ...baseInspection.classes[0], node_count: 2 }],
    });
    expect(tooManyNodes.success).toBe(false);
    if (!tooManyNodes.success) {
      expect(tooManyNodes.error.issues[0]?.path).toEqual(["classes"]);
    }
  });

  it("rejects whitespace-only reviewer.owner_id in contentWorkflowEvaluation", () => {
    expect(contentWorkflowEvaluation.safeParse(baseEvaluation).success).toBe(
      true,
    );
    expect(
      contentWorkflowEvaluation.safeParse({
        ...baseEvaluation,
        reviewer: { kind: "owner", owner_id: "   \t\n  " },
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate tags in contentWorkflowEntry and contentWorkflowSaveCommand", () => {
    expect(
      contentWorkflowEntry.safeParse({
        ...baseEntry,
        tags: ["promo", "launch"],
      }).success,
    ).toBe(true);
    expect(
      contentWorkflowEntry.safeParse({
        ...baseEntry,
        tags: ["promo", "promo"],
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowEntry.safeParse({
        ...baseEntry,
        tags: ["promo", " promo "],
      }).success,
    ).toBe(false);

    const baseSave = {
      source_run_id: "run_1",
      expected_run_revision: 1,
      expected_room_revision: 1,
      name: "Launch flow",
      summary: "Short promo flow",
      tags: ["promo", "launch"],
    };
    expect(contentWorkflowSaveCommand.safeParse(baseSave).success).toBe(true);
    expect(
      contentWorkflowSaveCommand.safeParse({
        ...baseSave,
        tags: ["promo", "promo"],
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowSaveCommand.safeParse({
        ...baseSave,
        tags: ["promo", " promo "],
      }).success,
    ).toBe(false);
    // Compatibility spellings read as the same tag: fullwidth letters
    // and a keycap digit must not let one tag sit twice in the list.
    expect(
      contentWorkflowEntry.safeParse({
        ...baseEntry,
        tags: ["promo", "\uFF50\uFF52\uFF4F\uFF4D\uFF4F"],
      }).success,
    ).toBe(false);
    expect(
      contentWorkflowSaveCommand.safeParse({
        ...baseSave,
        tags: ["promo1", "promo1\uFE0F\u20E3"],
      }).success,
    ).toBe(false);
  });

  it("rejects blank-rendering-only workflow names and tags, but keeps stored entries readable", () => {
    const blanks = ["\u2800", "\u115f\u1160", "\u3164", "\uffa0", "\u200d", "\u0085\u2800"];
    const baseSave = {
      source_run_id: "run_1",
      expected_run_revision: 1,
      expected_room_revision: 1,
      name: "Launch flow",
      summary: "Short promo flow",
      tags: ["promo"],
    };
    for (const blank of blanks) {
      expect(
        contentWorkflowEntry.safeParse({ ...baseEntry, name: blank }).success,
      ).toBe(false);
      expect(
        contentWorkflowEntry.safeParse({ ...baseEntry, tags: [blank] }).success,
      ).toBe(false);
      expect(
        contentWorkflowSaveCommand.safeParse({ ...baseSave, name: blank })
          .success,
      ).toBe(false);
      expect(
        contentWorkflowSaveCommand.safeParse({ ...baseSave, tags: [blank] })
          .success,
      ).toBe(false);
      const stored = storedContentWorkflowEntry.safeParse({
        ...baseEntry,
        name: blank,
        tags: [blank],
      });
      expect(stored.success).toBe(true);
      if (stored.success) {
        expect(stored.data.name).toBe(blank);
        expect(stored.data.tags).toEqual([blank]);
      }
    }
    expect(
      contentWorkflowEntry.safeParse({ ...baseEntry, name: "\u11ff" }).success,
    ).toBe(true);
    const mixed = contentWorkflowEntry.safeParse({
      ...baseEntry,
      name: "Launch \u2800flow",
      tags: ["pro\u200dmo"],
    });
    expect(mixed.success).toBe(true);
    if (mixed.success) {
      expect(mixed.data.name).toBe("Launch \u2800flow");
      expect(mixed.data.tags).toEqual(["pro\u200dmo"]);
    }
    const padded = storedContentWorkflowEntry.safeParse({ ...baseEntry, name: " \u2800 " });
    expect(padded.success).toBe(true);
    if (padded.success) expect(padded.data.name).toBe(" \u2800 ");
    expect(contentWorkflowEntry.safeParse({ ...baseEntry, name: " \u2800 " }).success).toBe(false);
  });
});
