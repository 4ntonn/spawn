import { describe, expect, it } from "vitest";
import { DomainError, type SqlLike } from "../src/common";
import { WorkspaceSessionFence } from "../src/session-fence";

const SCOPE = { owner_id: "owner_1", project_id: "project_1" };
const BINDING = {
  session_ref: "sess_1",
  session_epoch: 5,
  scope: SCOPE,
  expires_at_ms: 10_000,
};
const SUCCESSOR = { ...BINDING, session_epoch: 6, expires_at_ms: 20_000 };
const REVOCATION = {
  revocation_version: "spawn.session-revocation.v1",
  revocation_id: "rev_1",
  binding: BINDING,
  successor_epoch: 6,
} as const;

function makeFakeSql(): SqlLike {
  const fences = new Map<string, string>();
  const actions = new Map<
    string,
    { kind: string; body_hash: string; ack: string }
  >();
  return {
    exec(query: string, ...args: unknown[]) {
      const q = query.trim();
      if (q.startsWith("CREATE TABLE")) return [];
      if (q.startsWith("SELECT body FROM workspace_session_fences")) {
        const body = fences.get(String(args[0]));
        return (body !== undefined ? [{ body }] : []) as never;
      }
      if (q.startsWith("INSERT INTO workspace_session_fences")) {
        fences.set(String(args[0]), String(args[1]));
        return [];
      }
      if (q.startsWith("SELECT kind,body_hash,ack FROM workspace_session_actions")) {
        const row = actions.get(String(args[0]));
        return (row ? [row] : []) as never;
      }
      if (q.startsWith("INSERT INTO workspace_session_actions")) {
        actions.set(String(args[0]), {
          kind: String(args[1]),
          body_hash: String(args[2]),
          ack: String(args[3]),
        });
        return [];
      }
      throw new Error(`Unexpected SQL: ${q}`);
    },
  };
}

function enroll(fence: WorkspaceSessionFence, activationId: string, binding: typeof BINDING) {
  return fence.install(
    {
      enrollment_version: "spawn.session-enrollment.v1",
      activation_id: activationId,
      binding,
    },
    SCOPE,
    6_000,
  );
}

describe("session-fence revocation replay after successor enrollment", () => {
  it("returns the recorded ack when the exact revocation is redelivered immediately, before the successor enrolls", () => {
    const fence = new WorkspaceSessionFence(makeFakeSql());
    enroll(fence, "act_1", BINDING);
    const ack = fence.revoke(REVOCATION, SCOPE);

    // The revoked row already reserves successor epoch 6 in its epoch
    // field, but no successor binding has enrolled yet. The replay goes
    // through the same-generation revocation comparison and returns the
    // recorded ack, and the successor can still enroll afterwards.
    expect(fence.revoke(REVOCATION, SCOPE)).toEqual(ack);
    enroll(fence, "act_2", SUCCESSOR);
    expect(() => fence.assertCurrent(SUCCESSOR, SCOPE, 6_000)).not.toThrow();
    expect(() => fence.assertCurrent(BINDING, SCOPE, 6_000)).toThrow(DomainError);
  });

  it("returns the recorded ack when the exact revocation is redelivered after the successor enrolls", () => {
    const fence = new WorkspaceSessionFence(makeFakeSql());
    enroll(fence, "act_1", BINDING);
    const ack = fence.revoke(REVOCATION, SCOPE);
    enroll(fence, "act_2", SUCCESSOR);

    // The ack was lost and the caller redelivers the identical intent only
    // after the next generation has started. The ledger proves this exact
    // revocation already succeeded, so it must not surface as a conflict.
    expect(fence.revoke(REVOCATION, SCOPE)).toEqual(ack);

    // The replay must not disturb the successor generation.
    expect(() => fence.assertCurrent(SUCCESSOR, SCOPE, 6_000)).not.toThrow();
    expect(() => fence.assertCurrent(BINDING, SCOPE, 6_000)).toThrow(DomainError);
  });

  it("still returns the recorded ack after the successor generation is itself revoked", () => {
    const fence = new WorkspaceSessionFence(makeFakeSql());
    enroll(fence, "act_1", BINDING);
    const ack = fence.revoke(REVOCATION, SCOPE);
    enroll(fence, "act_2", SUCCESSOR);
    fence.revoke(
      {
        revocation_version: "spawn.session-revocation.v1",
        revocation_id: "rev_2",
        binding: SUCCESSOR,
        successor_epoch: 7,
      },
      SCOPE,
    );

    expect(fence.revoke(REVOCATION, SCOPE)).toEqual(ack);
  });

  it("still conflicts for a different revocation naming the superseded binding", () => {
    const fence = new WorkspaceSessionFence(makeFakeSql());
    enroll(fence, "act_1", BINDING);
    fence.revoke(REVOCATION, SCOPE);
    enroll(fence, "act_2", SUCCESSOR);

    expect(() =>
      fence.revoke({ ...REVOCATION, revocation_id: "rev_other" }, SCOPE),
    ).toThrow(
      expect.objectContaining({
        code: "SESSION_REVOCATION_CONFLICT",
        status: 409,
      }),
    );
  });
});
