import { describe, expect, it } from "vitest";
import { projection } from "../../src/api/roomSchemas";

function makeProjection(artifactIds: string[]) {
  return {
    room_id: "room-1",
    kind: "research" as const,
    name: "Research Room",
    description: "Public summary",
    artifact_summaries: artifactIds.map((artifact_id) => ({
      artifact_id,
      kind: "research_findings" as const,
      title: `Summary ${artifact_id}`,
    })),
    published_at: "2026-12-07T00:00:00.000Z",
  };
}

describe("projection artifact_summaries uniqueness", () => {
  it("accepts distinct artifact_ids in artifact_summaries", () => {
    const parsed = projection.safeParse(makeProjection(["art-1", "art-2"]));
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate artifact_ids in artifact_summaries", () => {
    const parsed = projection.safeParse(makeProjection(["art-1", "art-1"]));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["artifact_summaries"],
            message: "Duplicate artifact_id in artifact_summaries",
          }),
        ]),
      );
    }
  });
});
