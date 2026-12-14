import { describe, expect, it } from "vitest";
import {
  buildCreationPlan,
  creationDraftDigest,
  creationPlanDigest,
  exportCreationDraft,
  importCreationDraft,
  parseCreationDraft,
} from "../../src/features/creation/creationPlan";
import {
  createCreationProgress,
  markCreationStepUnknown,
  nextCreationStep,
  recordCreationStepSuccess,
  type CreationProgress,
} from "../../src/features/creation/creationProgress";

const draft = (questions: string[]) => ({
  schema_version: "spawn.creation-draft.v1",
  draft_id: "draft-1",
  revision: 1,
  agents: [],
  rooms: [{
    key: "research",
    input: {
      kind: "research", name: "Lab", description: "", visibility: "private", brief: "",
      config: { kind: "research", questions, citation_policy: "provided_sources_only" },
    },
    roles: [],
  }],
  lineage: [],
});

describe("fresh research creation admission and retained recovery", () => {
  it("rejects invisible research questions before building fresh reference requests", () => {
    for (const question of ["\u2800", "\u200b", "\u115f\u1160", "\u0085", "\u0007", "\u{13430}"]) {
      const retained = parseCreationDraft(draft([question]));
      const digest = creationDraftDigest(retained);
      expect(importCreationDraft(exportCreationDraft(retained))).toEqual(retained);
      expect(creationDraftDigest(retained)).toBe(digest);
      expect(() => buildCreationPlan(retained, "owner-project")).toThrow("INVALID_CREATION_DRAFT");
    }
  });

  it("permits empty research drafts, visible shaping and distinct quantities", () => {
    for (const questions of [[], ["می\u200cخواهم"], ["Measure 1½", "Measure 11/2"], ["Use x²", "Use x2"]]) {
      const plan = buildCreationPlan(draft(questions), "owner-project");
      const step = nextCreationStep(plan, createCreationProgress(plan));
      expect(step?.kind).toBe("room");
      if (step?.kind === "room") expect(step.input.config).toMatchObject({ questions });
    }
  });

  it("blocks a never-attempted retained plan but preserves recovery of its exact old command", () => {
    const plan = buildCreationPlan(draft(["What changed?"]), "owner-project");
    const step = plan.steps[0];
    if (step.kind !== "room") throw new Error("Expected room fixture");
    step.input.config = { kind: "research", questions: ["\u2800"], citation_policy: "provided_sources_only" };
    plan.digest = creationPlanDigest(plan);
    const pending = createCreationProgress(plan);
    expect(() => nextCreationStep(plan, pending)).toThrow("CREATION_ROOM_CONFIG_INVALID");

    // Model a journal retained after dispatch under the previous writer
    // policy. It is inert client progress; the host still reauthorizes it.
    const inflight: CreationProgress = {
      ...pending,
      steps: pending.steps.map((entry) => ({ ...entry, state: "inflight" })),
    };
    expect(nextCreationStep(plan, inflight)).toBeNull();
    const unknown = markCreationStepUnknown(plan, inflight, step.step_id);
    expect(nextCreationStep(plan, unknown)).toEqual(step);
    expect(unknown.steps[0].idempotency_key).toBe(pending.steps[0].idempotency_key);
    const succeeded = recordCreationStepSuccess(plan, unknown, step.step_id, { room_id: "room_1", revision: 1 });
    expect(nextCreationStep(plan, succeeded)).toBeNull();
    expect(plan.steps[0]).toEqual(step);
  });

  it("refuses a creation package that names a field twice", () => {
    const retained = parseCreationDraft(draft(["What changed?"]));
    const exported = exportCreationDraft(retained);
    const duplicated = exported.replace(
      '"draft_id":"draft-1"',
      '"draft_id":"other-draft","draft\\u005fid":"draft-1"',
    );
    expect(duplicated).not.toBe(exported);
    expect(() => importCreationDraft(duplicated)).toThrow(
      "INVALID_CREATION_JSON",
    );
    const nested = exported.replace(
      '"kind":"research","name":"Lab"',
      '"kind":"research","name":"Other","name":"Lab"',
    );
    expect(nested).not.toBe(exported);
    expect(() => importCreationDraft(nested)).toThrow(
      "INVALID_CREATION_JSON",
    );
    const quoted = draft(['{"draft_id":"a","draft_id":"b"}']);
    expect(importCreationDraft(exportCreationDraft(quoted))).toEqual(
      parseCreationDraft(quoted),
    );
  });
});
