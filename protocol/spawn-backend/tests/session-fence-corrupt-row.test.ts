import { describe, expect, it } from "vitest";
import { DomainError, type SqlLike } from "../src/common";
import {
  WorkspaceSessionFence,
  enrollmentIntent,
  sessionBinding,
} from "../src/session-fence";

const SCOPE = { owner_id: "owner_1", project_id: "project_1" };
const BINDING = {
  session_ref: "sess_1",
  session_epoch: 5,
  scope: SCOPE,
  expires_at_ms: 10_000,
};

function fakeSql(fences: Map<string, string>): SqlLike {
  const actions = new Map<string, { kind: string; body_hash: string; ack: string }>();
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

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

const CORRUPT = { code: "SESSION_FENCE_CORRUPT", status: 500 };

describe("session fence: a stored row whose binding or revocation no longer parses", () => {
  const rowsWithBadParts: Record<string, unknown> = {
    "no binding": { state: "active", epoch: 5, activation_id: "act_1", revocation: null },
    "binding with epoch 0": {
      binding: { ...BINDING, session_epoch: 0 },
      state: "active",
      epoch: 0,
      activation_id: "act_1",
      revocation: null,
    },
    "binding with an extra field": {
      binding: { ...BINDING, extra: true },
      state: "active",
      epoch: 5,
      activation_id: "act_1",
      revocation: null,
    },
    "row with an extra field": {
      binding: BINDING,
      state: "active",
      epoch: 5,
      activation_id: "act_1",
      revocation: null,
      extra: true,
    },
    "revoked without a revocation": {
      binding: BINDING,
      state: "revoked",
      epoch: 6,
      activation_id: "act_1",
      revocation: null,
    },
  };

  for (const [name, row] of Object.entries(rowsWithBadParts)) {
    it(`reports ${name} as SESSION_FENCE_CORRUPT, not INVALID_SESSION_INPUT`, () => {
      const fence = new WorkspaceSessionFence(
        fakeSql(new Map([["sess_1", JSON.stringify(row)]])),
      );
      const error = thrownBy(() => fence.assertUnrevoked(BINDING, SCOPE));
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject(CORRUPT);
      expect(thrownBy(() => fence.assertCurrent(BINDING, SCOPE, 1_000))).toMatchObject(
        CORRUPT,
      );
      const intent = enrollmentIntent({
        enrollment_version: "spawn.session-enrollment.v1",
        activation_id: "act_1",
        binding: BINDING,
      });
      expect(thrownBy(() => fence.install(intent, SCOPE, 1_000))).toMatchObject(
        CORRUPT,
      );
    });
  }

  it("keeps INVALID_SESSION_INPUT for caller input and a sound row working", () => {
    expect(thrownBy(() => sessionBinding({ ...BINDING, session_epoch: 0 }))).toMatchObject({
      code: "INVALID_SESSION_INPUT",
      status: 422,
    });
    const fence = new WorkspaceSessionFence(fakeSql(new Map()));
    const intent = enrollmentIntent({
      enrollment_version: "spawn.session-enrollment.v1",
      activation_id: "act_1",
      binding: BINDING,
    });
    expect(fence.install(intent, SCOPE, 1_000).state).toBe("active");
    expect(() => fence.assertUnrevoked(BINDING, SCOPE)).not.toThrow();
  });
});
