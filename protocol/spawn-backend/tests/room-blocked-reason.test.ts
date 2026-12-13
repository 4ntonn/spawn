import { describe, expect, it } from "vitest";
import { room, workflow } from "../../src/api/roomSchemas";

const role = {
  role_id: "role-1",
  role: "researcher" as const,
  agent_id: "agent-1",
  agent_version: 1,
  assigned_at: "2026-12-12T00:00:00.000Z",
};
const makeWorkflow = (reason: string | null) => ({
  workflow_id: "wf-1",
  room_id: "room-1",
  revision: 1,
  kind: "research_findings" as const,
  state: "blocked" as const,
  brief: "A brief.",
  context_snapshot: [],
  role_snapshot: [role],
  steps: [],
  artifact_ids: [],
  execution: null,
  reason,
  created_at: "2026-12-12T00:00:00.000Z",
  updated_at: "2026-12-12T00:00:00.000Z",
});
const makeRoom = (reason: string | null) => ({
  room_id: "room-1",
  project_id: "project-1",
  revision: 1,
  kind: "research" as const,
  name: "Room",
  description: "A room.",
  visibility: "private" as const,
  brief: "A brief.",
  config: {
    kind: "research" as const,
    questions: ["q1"],
    citation_policy: "provided_sources_only" as const,
  },
  roles: [role],
  context: [],
  linked_tasks: [],
  artifacts: [],
  capabilities: [],
  session: {
    session_id: "session-1",
    state: "blocked" as const,
    reason,
    adapter_id: null,
    created_at: "2026-12-12T00:00:00.000Z",
    updated_at: "2026-12-12T00:00:00.000Z",
  },
  created_at: "2026-12-12T00:00:00.000Z",
  updated_at: "2026-12-12T00:00:00.000Z",
});

describe("blocked workflow and session reasons", () => {
  it("accepts a blocked workflow and session that say why", () => {
    expect(workflow.safeParse(makeWorkflow("Waiting on input.")).success).toBe(true);
    expect(room.safeParse(makeRoom("Waiting on input.")).success).toBe(true);
  });

  it("rejects a blocked workflow or session with no visible reason", () => {
    for (const reason of [null, "", " \u200b", "\u0007", "\u0000", "\uFFF9", "\u{13430}"]) {
      expect(workflow.safeParse(makeWorkflow(reason)).success).toBe(false);
      expect(room.safeParse(makeRoom(reason)).success).toBe(false);
    }
  });
});
