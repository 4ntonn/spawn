import { describe, expect, it } from "vitest";
import {
  contentWorkflowEntry,
  contentWorkflowSaveCommand,
  storedContentWorkflowEntry,
} from "../../src/api/contentWorkflowSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const baseSave = {
  source_run_id: "run_1",
  expected_run_revision: 1,
  expected_room_revision: 1,
  name: "Launch flow",
  summary: "Short promo flow",
  tags: ["promo"],
};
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
const blanks = ["\u200b", "\u2800", "\u0085", "\uFFF9", "\u{13430}", " \u200b "];

describe("content workflow summary visibility", () => {
  it("keeps an omitted summary allowed: empty and whitespace-only still parse as empty", () => {
    for (const summary of ["", "   "]) {
      const save = contentWorkflowSaveCommand.safeParse({ ...baseSave, summary });
      expect(save.success).toBe(true);
      if (save.success) expect(save.data.summary).toBe("");
      expect(contentWorkflowEntry.safeParse({ ...baseEntry, summary }).success).toBe(true);
    }
  });

  it("refuses a blank-rendering summary on a fresh save and entry, at the summary path", () => {
    for (const summary of blanks) {
      const save = contentWorkflowSaveCommand.safeParse({ ...baseSave, summary });
      expect(save.success).toBe(false);
      if (!save.success) {
        expect(save.error.issues.some((issue) => issue.path.join(".") === "summary")).toBe(true);
      }
      expect(contentWorkflowEntry.safeParse({ ...baseEntry, summary }).success).toBe(false);
    }
  });

  it("accepts visible text carrying a joiner, and keeps a stored blank summary readable", () => {
    expect(
      contentWorkflowSaveCommand.safeParse({ ...baseSave, summary: "promo\u200dflow" }).success,
    ).toBe(true);
    // A summary stored before this rule must still replay.
    expect(
      storedContentWorkflowEntry.safeParse({ ...baseEntry, summary: "\u200b" }).success,
    ).toBe(true);
  });
});
