import { describe, expect, it } from "vitest";
import { DomainError, type SqlLike } from "../src/common";
import {
  WorkspaceSessionFence,
  enrollmentIntent,
  revocationIntent,
  type CoreSessionBinding,
  type SessionEnrollmentIntent,
  type SessionRevocationIntent,
} from "../src/session-fence";

const SCOPE = { owner_id: "owner_1", project_id: "project_1" };
const BINDING: CoreSessionBinding = {
  session_ref: "sess_1",
  session_epoch: 5,
  scope: SCOPE,
  expires_at_ms: 10_000,
};

function makeFakeSql(initial?: {
  fences?: Map<string, string>;
  actions?: Map<string, { kind: string; body_hash: string; ack: string }>;
}) {
  const fences = initial?.fences ?? new Map<string, string>();
  const actions =
    initial?.actions ??
    new Map<string, { kind: string; body_hash: string; ack: string }>();
  const sql: SqlLike = {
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
  return { sql, fences, actions };
}

function expectDomainError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ code, status });
}

describe("WorkspaceSessionFence input and stored-row guards", () => {
  it("refuses malformed install intents and scopes with INVALID_SESSION_INPUT before writing rows", () => {
    const valid = enrollmentIntent({
      enrollment_version: "spawn.session-enrollment.v1",
      activation_id: "act_1",
      binding: BINDING,
    });
    const badInputs: Array<
      [SessionEnrollmentIntent, CoreSessionBinding["scope"]]
    > = [
      [
        {
          ...valid,
          binding: { ...BINDING, expires_at_ms: Number.POSITIVE_INFINITY },
        },
        SCOPE,
      ],
      [
        { ...valid, binding: { ...BINDING, session_epoch: 0 } },
        SCOPE,
      ],
      [
        { ...valid, activation_id: "" },
        SCOPE,
      ],
      [null as unknown as SessionEnrollmentIntent, SCOPE],
      [valid, null as unknown as CoreSessionBinding["scope"]],
    ];

    for (const [badIntent, badScope] of badInputs) {
      const store = makeFakeSql();
      const fence = new WorkspaceSessionFence(store.sql);
      expectDomainError(
        () => fence.install(badIntent, badScope, 1_000),
        "INVALID_SESSION_INPUT",
        422,
      );
      expect(store.fences.size).toBe(0);
      expect(store.actions.size).toBe(0);
    }

    // Valid control installs and verifies cleanly.
    const store = makeFakeSql();
    const fence = new WorkspaceSessionFence(store.sql);
    expect(fence.install(valid, SCOPE, 1_000).state).toBe("active");
    expect(() => fence.assertCurrent(BINDING, SCOPE, 1_000)).not.toThrow();
  });

  it("refuses malformed revoke intents, bindings, and scopes with INVALID_SESSION_INPUT without mutating state", () => {
    const validRevoke = revocationIntent({
      revocation_version: "spawn.session-revocation.v1",
      revocation_id: "rev_1",
      binding: BINDING,
      successor_epoch: 6,
    });

    const badRevokes: Array<
      [SessionRevocationIntent, CoreSessionBinding["scope"]]
    > = [
      [{ ...validRevoke, successor_epoch: 99 }, SCOPE],
      [{ ...validRevoke, revocation_id: "" }, SCOPE],
      [null as unknown as SessionRevocationIntent, SCOPE],
      [validRevoke, null as unknown as CoreSessionBinding["scope"]],
    ];

    for (const [badIntent, badScope] of badRevokes) {
      const store = makeFakeSql();
      const fence = new WorkspaceSessionFence(store.sql);
      expectDomainError(
        () => fence.revoke(badIntent, badScope),
        "INVALID_SESSION_INPUT",
        422,
      );
      expect(store.fences.size).toBe(0);
      expect(store.actions.size).toBe(0);
    }

    const store = makeFakeSql();
    const fence = new WorkspaceSessionFence(store.sql);
    for (const [badBinding, badScope] of [
      [null as unknown as CoreSessionBinding, SCOPE],
      [{ ...BINDING, session_epoch: 0 }, SCOPE],
      [BINDING, null as unknown as CoreSessionBinding["scope"]],
      [BINDING, { owner_id: "", project_id: "project_1" }],
    ] as const) {
      expectDomainError(
        () => fence.assertUnrevoked(badBinding, badScope),
        "INVALID_SESSION_INPUT",
        422,
      );
      expectDomainError(
        () => fence.assertCurrent(badBinding, badScope, 1_000),
        "INVALID_SESSION_INPUT",
        422,
      );
    }

    // Valid scope mismatch still returns 403 SESSION_SCOPE_MISMATCH.
    expectDomainError(
      () =>
        fence.assertUnrevoked(BINDING, {
          owner_id: "other_owner",
          project_id: "project_1",
        }),
      "SESSION_SCOPE_MISMATCH",
      403,
    );
  });

  it("reports corrupt stored activation_id on active or revoked rows as SESSION_FENCE_CORRUPT", () => {
    const validRevoke = revocationIntent({
      revocation_version: "spawn.session-revocation.v1",
      revocation_id: "rev_1",
      binding: BINDING,
      successor_epoch: 6,
    });

    const corruptRows = [
      {
        binding: BINDING,
        activation_id: "",
        state: "active",
        epoch: 5,
        revocation: null,
      },
      {
        binding: BINDING,
        activation_id: 123,
        state: "revoked",
        epoch: 6,
        revocation: validRevoke,
      },
    ];

    for (const row of corruptRows) {
      const store = makeFakeSql({
        fences: new Map([["sess_1", JSON.stringify(row)]]),
      });
      const fence = new WorkspaceSessionFence(store.sql);
      expectDomainError(
        () => fence.assertUnrevoked(BINDING, SCOPE),
        "SESSION_FENCE_CORRUPT",
        500,
      );
    }
  });
});
