import { describe, expect, it } from "vitest";
import { enrollmentIntent, sessionData } from "../src/session-fence";

describe("sessionData expansion budget", () => {
  it("refuses a shared-object DAG instead of copying its expansion", () => {
    // Depth 7 and 2 keys per object are both inside the per-node caps, but
    // the copy has 255 nodes from 8 distinct objects; at the 16-key cap the
    // same shape expands to 16^7 leaves before schema validation runs.
    let dag: unknown = { v: "x" };
    for (let i = 0; i < 7; i++) dag = { a: dag, b: dag };
    expect(() => sessionData(dag)).toThrow(
      expect.objectContaining({ code: "INVALID_SESSION_INPUT", status: 422 }),
    );
  });

  it("still copies ordinary session inputs", () => {
    const intent = {
      enrollment_version: "spawn.session-enrollment.v1",
      activation_id: "act_1",
      binding: {
        session_ref: "sess_1",
        session_epoch: 1,
        scope: { owner_id: "owner_1", project_id: "project_1" },
        expires_at_ms: 10_000,
      },
    };
    expect(sessionData(intent)).toEqual(intent);
    expect(enrollmentIntent(intent)).toEqual(intent);
    const shared = { owner_id: "owner_1", project_id: "project_1" };
    expect(sessionData({ a: shared, b: shared })).toEqual({
      a: shared,
      b: shared,
    });
  });
});
