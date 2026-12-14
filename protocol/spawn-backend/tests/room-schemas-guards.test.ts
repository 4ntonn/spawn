import { describe, expect, it } from "vitest";
import {
  artifact,
  config,
    researchConfigForWrite,
  room,
  taskLink,
  workflow,
} from "../../src/api/roomSchemas";

const baseRole = (role_id: string) => ({
  role_id,
  role: "researcher" as const,
  agent_id: "agent-1",
  agent_version: 1,
  assigned_at: "2026-12-01T00:00:00Z",
});

const baseArtifact = {
  artifact_id: "art-1",
  room_id: "room-1",
  kind: "image" as const,
  title: "Hero frame",
  content: {
    type: "media" as const,
    url: "https://example.invalid/hero.png",
    mime_type: "image/png" as const,
    caption: "Hero",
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

const baseRoom = {
  room_id: "room-1",
  project_id: "proj-1",
  revision: 1,
  kind: "research" as const,
  name: "Room",
  description: "Desc",
  visibility: "private" as const,
  brief: "Brief",
  config: {
    kind: "research" as const,
    questions: ["q1"],
    citation_policy: "provided_sources_only" as const,
  },
  roles: [baseRole("role-1")],
  context: [
    {
      context_id: "ctx-1",
      kind: "note" as const,
      title: "Note",
      text: "Body",
      path: null,
      url: null,
      content_hash: `sha256:${"b".repeat(64)}`,
      provenance: "owner_provided_unverified" as const,
      created_at: "2026-12-01T00:00:00Z",
    },
  ],
  linked_tasks: [],
  artifacts: [baseArtifact],
  capabilities: [
    {
      name: "room.context" as const,
      available: true,
      reason: null,
      execution_mode: "live" as const,
      requires_confirmation: false,
    },
  ],
  session: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

const baseStep = (step_id: string, role_id: string) => ({
  step_id,
  role_id,
  stage: "research" as const,
  state: "pending" as const,
  task_id: null,
  run_id: null,
  artifact_ids: [],
  budget_cap_micro_usd: "100",
  error_code: null,
});

// Shared taskLink fixture for this file: #766's taskLink tests use these
// same values, so keep a single baseTaskLink here rather than one per PR.
const baseTaskLink = {
  task_id: "task-1",
  run_id: "run-1",
  role_id: "role-1",
  agent_id: "agent-1",
  agent_version: 1,
  workflow_id: null,
  state: "queued" as const,
  artifact_ids: ["art-1", "art-2"],
  created_at: "2026-12-01T00:00:00Z",
};

const baseWorkflow = {
  workflow_id: "wf-1",
  room_id: "room-1",
  revision: 1,
  kind: "research_findings" as const,
  state: "draft" as const,
  brief: "Brief",
  context_snapshot: [],
  role_snapshot: [baseRole("role-1")],
  steps: [baseStep("step-1", "role-1")],
  artifact_ids: [],
  execution: null,
  reason: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

describe("roomSchemas artifact-kind, uniqueness, and numeric guards", () => {
  it("rejects artifacts whose content.type or media mime_type disagrees with artifact.kind", () => {
    expect(artifact.safeParse(baseArtifact).success).toBe(true);

    const wrongType = artifact.safeParse({
      ...baseArtifact,
      kind: "image",
      content: { type: "text", text: "not an image" },
    });
    expect(wrongType.success).toBe(false);
    if (!wrongType.success) {
      expect(wrongType.error.issues[0]?.path).toEqual(["content"]);
    }

    const wrongMediaMime = artifact.safeParse({
      ...baseArtifact,
      kind: "image",
      content: { ...baseArtifact.content, mime_type: "video/mp4" },
    });
    expect(wrongMediaMime.success).toBe(false);

    const videoWithImage = artifact.safeParse({
      ...baseArtifact,
      kind: "video",
      content: { ...baseArtifact.content, mime_type: "image/png" },
    });
    expect(videoWithImage.success).toBe(false);
  });

  it("rejects duplicate IDs in room collections and workflow snapshots/steps", () => {
    expect(room.safeParse(baseRoom).success).toBe(true);
    expect(workflow.safeParse(baseWorkflow).success).toBe(true);

    const dupRole = room.safeParse({
      ...baseRoom,
      roles: [baseRole("role-1"), baseRole("role-1")],
    });
    expect(dupRole.success).toBe(false);
    if (!dupRole.success) {
      expect(dupRole.error.issues[0]?.path).toEqual(["roles", 1, "role_id"]);
    }

    const dupContext = room.safeParse({
      ...baseRoom,
      context: [baseRoom.context[0], baseRoom.context[0]],
    });
    expect(dupContext.success).toBe(false);

    const dupArtifact = room.safeParse({
      ...baseRoom,
      artifacts: [baseArtifact, baseArtifact],
    });
    expect(dupArtifact.success).toBe(false);

    const dupCap = room.safeParse({
      ...baseRoom,
      capabilities: [baseRoom.capabilities[0], baseRoom.capabilities[0]],
    });
    expect(dupCap.success).toBe(false);

    expect(taskLink.safeParse(baseTaskLink).success).toBe(true);

    const dupTaskLink = room.safeParse({
      ...baseRoom,
      linked_tasks: [baseTaskLink, baseTaskLink],
    });
    expect(dupTaskLink.success).toBe(false);
    if (!dupTaskLink.success) {
      expect(dupTaskLink.error.issues[0]?.path).toEqual([
        "linked_tasks",
        1,
        "task_id",
      ]);
    }

    const sameTaskOtherRun = room.safeParse({
      ...baseRoom,
      linked_tasks: [baseTaskLink, { ...baseTaskLink, run_id: "run-2" }],
    });
    expect(sameTaskOtherRun.success).toBe(true);

    // `:` is legal inside an id, so distinct pairs whose joined
    // `task_id:run_id` strings collide must still be accepted.
    const colonPairs = room.safeParse({
      ...baseRoom,
      linked_tasks: [
        { ...baseTaskLink, task_id: "a:b", run_id: "c" },
        { ...baseTaskLink, task_id: "a", run_id: "b:c" },
      ],
    });
    expect(colonPairs.success).toBe(true);

    // ...while the same colon pair twice is still a duplicate.
    const colonDup = room.safeParse({
      ...baseRoom,
      linked_tasks: [
        { ...baseTaskLink, task_id: "a:b", run_id: "c" },
        { ...baseTaskLink, task_id: "a:b", run_id: "c" },
      ],
    });
    expect(colonDup.success).toBe(false);

    const dupStep = workflow.safeParse({
      ...baseWorkflow,
      steps: [baseStep("step-1", "role-1"), baseStep("step-1", "role-1")],
    });
    expect(dupStep.success).toBe(false);
    if (!dupStep.success) {
      expect(dupStep.error.issues[0]?.path).toEqual(["steps", 1, "step_id"]);
    }

    const dupSnapshotRole = workflow.safeParse({
      ...baseWorkflow,
      role_snapshot: [baseRole("role-1"), baseRole("role-1")],
    });
    expect(dupSnapshotRole.success).toBe(false);
  });

  it("rejects duplicate ids in artifact provenance lists", () => {
    const distinct = artifact.safeParse({
      ...baseArtifact,
      provenance: {
        ...baseArtifact.provenance,
        context_ids: ["ctx-1", "ctx-2"],
        input_artifact_ids: ["art-9", "art-8"],
      },
    });
    expect(distinct.success).toBe(true);

    const dupContextIds = artifact.safeParse({
      ...baseArtifact,
      provenance: {
        ...baseArtifact.provenance,
        context_ids: ["ctx-1", "ctx-1"],
      },
    });
    expect(dupContextIds.success).toBe(false);
    if (!dupContextIds.success) {
      expect(dupContextIds.error.issues[0]?.path).toEqual([
        "provenance",
        "context_ids",
        1,
      ]);
    }

    const dupInputIds = artifact.safeParse({
      ...baseArtifact,
      provenance: {
        ...baseArtifact.provenance,
        input_artifact_ids: ["art-9", "art-9"],
      },
    });
    expect(dupInputIds.success).toBe(false);
    if (!dupInputIds.success) {
      expect(dupInputIds.error.issues[0]?.path).toEqual([
        "provenance",
        "input_artifact_ids",
        1,
      ]);
    }
  });

  it("rejects invalid code_review finding lines and negative/non-finite/out-of-range video shot duration_seconds", () => {
    for (const badLine of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        artifact.safeParse({
          ...baseArtifact,
          kind: "code_review",
          content: {
            type: "code_review",
            summary: "Review",
            verdict: "approve",
            findings: [
              { severity: "info", file: "a.ts", line: badLine, message: "ok" },
            ],
          },
        }).success,
        `line=${badLine}`,
      ).toBe(false);
    }

    for (const badDuration of [-1, 0, 1000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        config.safeParse({
          kind: "video",
          storyboard: "Board",
          shots: [
            {
              shot_id: "shot-1",
              description: "Opening",
              duration_seconds: badDuration,
            },
          ],
        }).success,
        `duration=${badDuration}`,
      ).toBe(false);
    }

    for (const goodDuration of [null, 0.1, 600, 1]) {
      expect(
        config.safeParse({
          kind: "video",
          storyboard: "Board",
          shots: [
            {
              shot_id: "shot-1",
              description: "Opening",
              duration_seconds: goodDuration,
            },
          ],
        }).success,
        `duration=${goodDuration}`,
      ).toBe(true);
    }
  });

  it("accepts video configs with 1-32 shots", () => {
    const makeShot = (n: number) => ({
      shot_id: `shot-${n}`,
      description: "Shot",
      duration_seconds: 1,
    });
    const videoConfig = (count: number) => ({
      kind: "video" as const,
      storyboard: "Board",
      shots: Array.from({ length: count }, (_, i) => makeShot(i + 1)),
    });
    // 0 and 33 shots are read-compatible; see room-config-read-compat.test.ts.
    expect(config.safeParse(videoConfig(1)).success).toBe(true);
    expect(config.safeParse(videoConfig(32)).success).toBe(true);
  });

  it("accepts 1-16 research questions and rejects blank or duplicate questions", () => {
    const researchConfig = (questions: string[]) => ({
      kind: "research" as const,
      questions,
      citation_policy: "provided_sources_only" as const,
    });
    // 0 and 17 questions are read-compatible; see room-config-read-compat.test.ts.
    expect(config.safeParse(researchConfig(["q1"])).success).toBe(true);
    expect(
      config.safeParse(
        researchConfig(Array.from({ length: 16 }, (_, i) => `q${i + 1}`)),
      ).success,
    ).toBe(true);

    // A question must not be empty or blank.
    expect(config.safeParse(researchConfig([""])).success).toBe(false);
    expect(config.safeParse(researchConfig(["   "])).success).toBe(false);
    expect(config.safeParse(researchConfig(["q1", ""])).success).toBe(false);
    // A question of only blank-rendering characters passes trim().min(1)
    // but renders as nothing — same hole as the unavailable-reason gates.
        // New writes reject it (researchConfigForWrite); the stored-room
        // reader (config) keeps accepting it, or a room saved before this
        // rule would become unreadable (rndrntwrk review on #1697).
    for (const blank of [
      "\u2800",
      "\u115F\u1160",
      "\u3164",
      "\uFFA0",
      "\u200B",
      "\u200C\u200D",
      "\u2060",
      "\u00AD",
      "\u034F",
      " \u2800 ",
  ]) {
      expect(
        researchConfigForWrite.safeParse(researchConfig([blank])).success,
        JSON.stringify(blank),
    ).toBe(false);
            expect(
                      config.safeParse(researchConfig([blank])).success,
                      JSON.stringify(blank),
                    ).toBe(true);
    }
    // Visible questions still parse, incluing blank-rendering characters
        // inside visible words — on write and on read alike.
        expect(
                researchConfigForWrite.safeParse(
                          researchConfig(["Launch \u2800flow?"]),
                        ).success,
              ).toBe(true);
    expect(
      config.safeParse(researchConfig(["Launch \u2800flow?"])).success,
  ).toBe(true);
        expect(
                researchConfigForWrite.safeParse(researchConfig(["A\u200DB?"]))
                  .success,
              ).toBe(true);
    expect(config.safeParse(researchConfig(["A\u200DB?"])).success).toBe(true);

    // Duplicates, including padded or canonically-equivalent spellings
    // (like shot ids), waste one of the 16 slots.
    expect(config.safeParse(researchConfig(["q1", "q1"])).success).toBe(false);
    expect(config.safeParse(researchConfig(["q1", " q1 "])).success).toBe(false);
    expect(
      config.safeParse(researchConfig(["Café?", "Café?"])).success,
    ).toBe(false);
    expect(
      config.safeParse(researchConfig(["q1", "q2"])).success,
    ).toBe(true);

    // Same 2048 cap backrooms/check.mjs enforces per question — that
    // cap is UTF-8 bytes, so the boundary is measured in bytes too.
    expect(
      config.safeParse(researchConfig(["x".repeat(10000)])).success,
    ).toBe(false);
    expect(
      config.safeParse(researchConfig(["x".repeat(2049)])).success,
    ).toBe(false);
    expect(
      config.safeParse(researchConfig(["x".repeat(2048)])).success,
    ).toBe(true);
    // "é" is 2 bytes but 1 UTF-16 code unit: 1024 of them are exactly
    // 2048 bytes (accepted), 1025 are 2050 bytes (rejected) even
    // though both are under 2048 code units.
    expect(
      config.safeParse(researchConfig(["é".repeat(1024)])).success,
    ).toBe(true);
    expect(
      config.safeParse(researchConfig(["é".repeat(1025)])).success,
    ).toBe(false);
  });
  it("keeps historical room token identities readable without changing their bytes", () => {
    for (const text of ["\u200b", "\u200c\u200d", "\u2800", "\u3164", "   ", "A\u200dB"]) {
      const retained = { ...baseRoom, token_identity: { name: text, symbol: text } };
      expect(room.parse(retained).token_identity).toEqual(retained.token_identity);
    }
  });

});
