import { describe, expect, it } from "vitest";
import { artifact } from "../../src/api/roomSchemas";

function makeArtifact(file: string | null, line: number | null) {
  return {
    artifact_id: "art-1",
    room_id: "room-1",
    kind: "code_review" as const,
    title: "Review",
    content: {
      type: "code_review" as const,
      summary: "Review",
      verdict: "request_changes" as const,
      findings: [
        { severity: "warning" as const, file, line, message: "Check this." },
      ],
    },
    status: "proposed" as const,
    revision: 1,
    content_hash: `sha256:${"a".repeat(64)}`,
    provenance: {
      source: "model_generated" as const,
      task_id: null,
      run_id: null,
      workflow_id: null,
      agent_id: null,
      agent_version: null,
      context_ids: [],
      input_artifact_ids: [],
      execution_mode: "live" as const,
    },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

describe("code_review finding line/file coherence", () => {
  it("accepts a finding with a file and line, and one with neither", () => {
    expect(artifact.safeParse(makeArtifact("src/app.ts", 12)).success).toBe(
      true,
    );
    expect(artifact.safeParse(makeArtifact(null, null)).success).toBe(true);
    expect(artifact.safeParse(makeArtifact("src/app.ts", null)).success).toBe(
      true,
    );
  });

  it("rejects a line number without a file", () => {
    const parsed = artifact.safeParse(makeArtifact(null, 12));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["content", "findings", 0, "line"],
            message: "code_review finding line requires a file",
          }),
        ]),
      );
    }
    expect(artifact.safeParse(makeArtifact(" ", 12)).success).toBe(false);
    // Blank-rendering spellings trim() alone lets through.
    expect(artifact.safeParse(makeArtifact("\u200b", 12)).success).toBe(false);
    expect(artifact.safeParse(makeArtifact("\u2800", 12)).success).toBe(false);
    expect(artifact.safeParse(makeArtifact("\u0007", 12)).success).toBe(false);
    expect(artifact.safeParse(makeArtifact("\uFFF9", 12)).success).toBe(false);
    expect(artifact.safeParse(makeArtifact("\u{13430}", 12)).success).toBe(false);
  });
});
