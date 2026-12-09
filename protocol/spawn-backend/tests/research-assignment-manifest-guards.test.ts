import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { hashResearchAssignmentManifest } from "../src/core/research-experiment-record";

function expectInvalid(input: unknown) {
  let caught: unknown;
  try {
    hashResearchAssignmentManifest(input as never);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe("RESEARCH_RECORD_INVALID");
  expect((caught as DomainError).status).toBe(422);
}

describe("hashResearchAssignmentManifest runtime input guards", () => {
  it("rejects malformed records, sparse arrays, non-string IDs, throwing getters, and revoked proxies with 422 RESEARCH_RECORD_INVALID", () => {
    const sparse = new Array(1);
    const throwingGetter = Object.defineProperty({}, "assignments", {
      enumerable: true,
      get() {
        throw new TypeError("getter failed");
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwingLengthArray = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === "length") throw new TypeError("length failed");
        return Reflect.get(target, prop, receiver);
      },
    });
    const revocableArray = Proxy.revocable([], {});
    revocableArray.revoke();

    const validAssignment = {
      assignment_id: "a1",
      unit_id: "u1",
      lineage_id: "l1",
      condition_id: "c1",
      attempt_ids: ["t1"],
    };

    for (const bad of [
      null,
      undefined,
      [],
      "bad",
      { assignments: null, attempts: [] },
      { assignments: [], attempts: null },
      { assignments: sparse, attempts: [] },
      { assignments: [], attempts: sparse },
      { assignments: [null], attempts: [] },
      { assignments: [{ ...validAssignment, attempt_ids: null }], attempts: [] },
      { assignments: [{ ...validAssignment, attempt_ids: sparse }], attempts: [] },
      { assignments: [{ ...validAssignment, attempt_ids: [123] }], attempts: [] },
      { assignments: [{ ...validAssignment, assignment_id: 42 }], attempts: [] },
      { assignments: [validAssignment], attempts: [null] },
      { assignments: [validAssignment], attempts: [{ attempt_id: "t1", assignment_id: "a1", task_id: 99 }] },
      throwingGetter,
      revocable.proxy,
      { assignments: throwingLengthArray, attempts: [] },
      { assignments: [], attempts: throwingLengthArray },
      { assignments: revocableArray.proxy, attempts: [] },
      { assignments: [], attempts: revocableArray.proxy },
    ]) {
      expectInvalid(bad);
    }
  });

  it.each(["assignments", "attempts"])("normalizes any value thrown while reading %s", (field) => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const thrown of [revoked.proxy, new DomainError("UNRELATED", 503)]) {
      const record = { assignments: [], attempts: [] };
      Object.defineProperty(record, field, { get() { throw thrown; } });
      expectInvalid(record);
    }
  });

  it("reads record.assignments, record.attempts, and nested attempt_ids slots only once per call", () => {
    let assignmentReads = 0;
    let attemptReads = 0;
    let nestedSlotReads = 0;
    const attemptIds: unknown[] = ["t1"];
    Object.defineProperty(attemptIds, 0, {
      enumerable: true,
      configurable: true,
      get() {
        nestedSlotReads++;
        if (nestedSlotReads > 1) throw new Error("attempt_ids[0] read twice");
        return "t1";
      },
    });
    const record = {
      get assignments() {
        assignmentReads++;
        if (assignmentReads > 1) throw new Error("assignments read twice");
        return [{ assignment_id: "a1", unit_id: "u1", lineage_id: "l1", condition_id: "c1", attempt_ids: attemptIds }];
      },
      get attempts() {
        attemptReads++;
        if (attemptReads > 1) throw new Error("attempts read twice");
        return [{ attempt_id: "t1", assignment_id: "a1", task_id: "k1" }];
      },
    };
    const digest = hashResearchAssignmentManifest(record as never);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(assignmentReads).toBe(1);
    expect(attemptReads).toBe(1);
    expect(nestedSlotReads).toBe(1);
  });

  it("produces a deterministic order-independent hash for valid manifests", () => {
    const first = hashResearchAssignmentManifest({
      assignments: [
        { assignment_id: "a2", unit_id: "u2", lineage_id: "l2", condition_id: "c2", attempt_ids: ["t2", "t1"] },
        { assignment_id: "a1", unit_id: "u1", lineage_id: "l1", condition_id: "c1", attempt_ids: ["t0"] },
      ],
      attempts: [
        { attempt_id: "t2", assignment_id: "a2", task_id: "k2" },
        { attempt_id: "t1", assignment_id: "a2", task_id: "k1" },
      ],
    } as never);
    const second = hashResearchAssignmentManifest({
      assignments: [
        { assignment_id: "a1", unit_id: "u1", lineage_id: "l1", condition_id: "c1", attempt_ids: ["t0"] },
        { assignment_id: "a2", unit_id: "u2", lineage_id: "l2", condition_id: "c2", attempt_ids: ["t1", "t2"] },
      ],
      attempts: [
        { attempt_id: "t1", assignment_id: "a2", task_id: "k1" },
        { attempt_id: "t2", assignment_id: "a2", task_id: "k2" },
      ],
    } as never);
    expect(first).toBe(second);
    expect(first).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});
