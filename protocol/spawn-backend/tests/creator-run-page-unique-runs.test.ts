import { describe, expect, it } from "vitest";
import { creatorRunPage } from "../../src/api/creatorPipelineSchemas";

const DIGEST = `sha256:${"a".repeat(64)}`;

function makeRun(runId: string) {
  return {
    run_id: runId,
    pipeline_id: "pipe-1",
    room_id: "room-1",
    revision: 1,
    review: {
      review_id: "rev-1",
      review_hash: DIGEST,
      pipeline_id: "pipe-1",
      room_id: "room-1",
      draft_revision: 1,
      definition_hash: DIGEST,
      room_revision: 1,
      capability_hash: DIGEST,
      authority_hash: DIGEST,
      expires_at: 1_800_000_000_000,
      definition: {
        version: 1 as const,
        name: "Test pipeline",
        preset_id: null,
        sources: [
          {
            source_id: "src-1",
            name: "clip.mp4",
            fingerprint: "b".repeat(64),
            bytes: 1024,
            duration_ms: 5000,
            mime_type: "video/mp4" as const,
          },
        ],
        nodes: [
          {
            node_id: "clip-1",
            kind: "render_clip" as const,
            source: { kind: "local" as const, source_id: "src-1" },
            in_ms: 0,
            out_ms: 3000,
            aspect: "16:9" as const,
            crop: { x: 0, y: 0, width: 1, height: 1 },
            captions: [],
            audio: "source" as const,
          },
        ],
      },
      total_micro_usd: "0",
      generations: [],
    },
    shared_budget_id: null,
    state: "running" as const,
    nodes: [{ node_id: "clip-1", state: "waiting" as const }],
    created_at: "2026-12-08T00:00:00Z",
    updated_at: "2026-12-08T00:00:00Z",
  };
}

describe("creatorRunPage.runs uniqueness", () => {
  it("accepts a page with distinct run IDs", () => {
    const parsed = creatorRunPage.safeParse({
      runs: [makeRun("run-1"), makeRun("run-2")],
      next_cursor: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a page containing duplicate run IDs", () => {
    const parsed = creatorRunPage.safeParse({
      runs: [makeRun("run-1"), makeRun("run-1")],
      next_cursor: null,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["runs"],
            message: "Duplicate run ID",
          }),
        ]),
      );
    }
  });
});
