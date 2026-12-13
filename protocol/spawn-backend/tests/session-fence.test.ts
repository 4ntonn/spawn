import { describe, expect, it } from "vitest";
import { DomainError, type SqlLike } from "../src/common";
import {
  WorkspaceSessionFence,
  enrollmentIntent,
  revocationAck,
  sessionData,
} from "../src/session-fence";

const SCOPE = { owner_id: "owner_1", project_id: "project_1" };
const BINDING = {
  session_ref: "sess_1",
  session_epoch: 5,
  scope: SCOPE,
  expires_at_ms: 10_000,
};

function makeFakeSql(overrides?: {
  fences?: Map<string, string>;
  actions?: Map<string, { kind: string; body_hash: string; ack: string }>;
}): SqlLike {
  const fences = overrides?.fences ?? new Map<string, string>();
  const actions =
    overrides?.actions ??
    new Map<string, { kind: string; body_hash: string; ack: string }>();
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

describe("session-fence hardening", () => {
  it("rejects revocationAck when successor_epoch is not session_epoch + 1 or overflows", () => {
    for (const bad of [
      {
        ack_version: "spawn.session-revocation-ack.v1",
        revocation_id: "rev_1",
        binding: BINDING,
        successor_epoch: 1,
        state: "revoked",
      },
      {
        ack_version: "spawn.session-revocation-ack.v1",
        revocation_id: "rev_1",
        binding: BINDING,
        successor_epoch: 5,
        state: "revoked",
      },
      {
        ack_version: "spawn.session-revocation-ack.v1",
        revocation_id: "rev_1",
        binding: { ...BINDING, session_epoch: Number.MAX_SAFE_INTEGER },
        successor_epoch: Number.MAX_SAFE_INTEGER,
        state: "revoked",
      },
    ]) {
      expect(() => revocationAck(bad)).toThrow(DomainError);
    }
  });

  it("rejects non-finite, negative, or fractional now timestamps in install and assertCurrent", () => {
    const fence = new WorkspaceSessionFence(makeFakeSql());
    const intent = enrollmentIntent({
      enrollment_version: "spawn.session-enrollment.v1",
      activation_id: "act_1",
      binding: BINDING,
    });
    for (const badNow of [-Infinity, -1, 1.5, Number.NaN, Infinity]) {
      expect(() => fence.install(intent, SCOPE, badNow)).toThrow(
        expect.objectContaining({ code: "INVALID_SESSION_INPUT", status: 422 }),
      );
    }
    fence.install(intent, SCOPE, 5_000);
    for (const badNow of [-Infinity, -1, 1.5, Number.NaN, Infinity]) {
      expect(() => fence.assertCurrent(BINDING, SCOPE, badNow)).toThrow(
        expect.objectContaining({ code: "INVALID_SESSION_INPUT", status: 422 }),
      );
    }
  });

  it("rejects -0 in sessionData and fails closed with SESSION_FENCE_CORRUPT on malformed stored JSON", () => {
    expect(() => sessionData(-0)).toThrow(
      expect.objectContaining({ code: "INVALID_SESSION_INPUT", status: 422 }),
    );
    const badFences = new Map<string, string>([
      ["sess_1", "{not valid json"],
    ]);
    const fence1 = new WorkspaceSessionFence(makeFakeSql({ fences: badFences }));
    expect(() => fence1.assertUnrevoked(BINDING, SCOPE)).toThrow(
      expect.objectContaining({ code: "SESSION_FENCE_CORRUPT", status: 500 }),
    );
    const nullFences = new Map<string, string>([["sess_1", "null"]]);
    const fence2 = new WorkspaceSessionFence(makeFakeSql({ fences: nullFences }));
    expect(() => fence2.assertUnrevoked(BINDING, SCOPE)).toThrow(
      expect.objectContaining({ code: "SESSION_FENCE_CORRUPT", status: 500 }),
    );
  });

  it("enrolls the successor epoch after revocation and refuses other epochs", () => {
    const fence = new WorkspaceSessionFence(makeFakeSql());
    fence.install(
      enrollmentIntent({
        enrollment_version: "spawn.session-enrollment.v1",
        activation_id: "act_1",
        binding: BINDING,
      }),
      SCOPE,
      5_000,
    );
    fence.revoke(
      {
        revocation_version: "spawn.session-revocation.v1",
        revocation_id: "rev_1",
        binding: BINDING,
        successor_epoch: 6,
      },
      SCOPE,
    );
    const successor = { ...BINDING, session_epoch: 6, expires_at_ms: 20_000 };
    // Skipping past the recorded successor epoch is still a revoked ref.
    expect(() =>
      fence.install(
        enrollmentIntent({
          enrollment_version: "spawn.session-enrollment.v1",
          activation_id: "act_3",
          binding: { ...successor, session_epoch: 7 },
        }),
        SCOPE,
        6_000,
      ),
    ).toThrow(expect.objectContaining({ code: "SESSION_REVOKED", status: 401 }));
    const ack = fence.install(
      enrollmentIntent({
        enrollment_version: "spawn.session-enrollment.v1",
        activation_id: "act_2",
        binding: successor,
      }),
      SCOPE,
      6_000,
    );
    expect(ack.binding.session_epoch).toBe(6);
    expect(() => fence.assertCurrent(successor, SCOPE, 6_000)).not.toThrow();
    expect(() => fence.assertCurrent(BINDING, SCOPE, 6_000)).toThrow(DomainError);
  });
});
