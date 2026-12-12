import { describe, expect, it } from "vitest";
import { characterReview } from "../../src/api/characterMediaSchemas";

function makeContext(contextId: string) {
  return {
    context_id: contextId,
    kind: "note" as const,
    title: "Reference",
    text: "Character notes",
    path: null,
    url: null,
    content_hash: "sha256:abc",
    provenance: "owner_provided_unverified" as const,
    created_at: "2026-12-07T00:00:00.000Z",
  };
}

function makeReview(contextSnapshot: ReturnType<typeof makeContext>[]) {
  return {
    workflow: {
      workflow_id: "wf-1",
      room_id: "room-1",
      revision: 1,
      kind: "image" as const,
      state: "running" as const,
      execution_mode: "live" as const,
      job_id: "job-1",
      stopped: false,
      result_access_allowed: true,
      created_at: "2026-12-07T00:00:00.000Z",
      updated_at: "2026-12-07T00:00:00.000Z",
    },
    request: {
      kind: "image" as const,
      model: "openai/gpt-image-2.5-flare",
      aspect_ratio: "1:1",
      quality: "medium" as const,
      prompt: "Character portrait",
    },
    consent: {
      mode: "live" as const,
      allow_media_calls: true as const,
      max_budget_micro_usd: "10000",
      allow_reference_disclosure: false,
      allow_result_access: true as const,
    },
    room_revision: 1,
    role_snapshot: {
      role_id: "role-1",
      role: "artist" as const,
      agent_id: "agent-1",
      agent_version: 1,
      assigned_at: "2026-12-07T00:00:00.000Z",
    },
    context_snapshot: contextSnapshot,
    input_artifact_ids: ["art-1"],
  };
}

describe("characterReview context_snapshot uniqueness", () => {
  it("accepts distinct context_ids in context_snapshot", () => {
    const parsed = characterReview.safeParse(
      makeReview([makeContext("ctx-1"), makeContext("ctx-2")]),
    );
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate context_ids in context_snapshot", () => {
    const parsed = characterReview.safeParse(
      makeReview([makeContext("ctx-1"), makeContext("ctx-1")]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["context_snapshot"],
            message: "Duplicate context_id in context_snapshot",
          }),
        ]),
      );
    }
  });
});
