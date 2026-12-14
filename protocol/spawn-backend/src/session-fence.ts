import { z } from "zod";
import { assert, hash, rows, type SqlLike } from "./common";

/** Internal Core component. No public route mounts this lifecycle. Valid JSON,
 * hashes and these declarations do not authenticate a sender or grant authority. */
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const integer = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const scopeSchema = z
  .object({ owner_id: identifier, project_id: identifier })
  .strict();
const bindingSchema = z
  .object({
    session_ref: identifier,
    session_epoch: integer,
    scope: scopeSchema,
    expires_at_ms: integer,
  })
  .strict();
const enrollmentSchema = z
  .object({
    enrollment_version: z.literal("spawn.session-enrollment.v1"),
    activation_id: identifier,
    binding: bindingSchema,
  })
  .strict();
const enrollmentAckSchema = z
  .object({
    ack_version: z.literal("spawn.session-enrollment-ack.v1"),
    activation_id: identifier,
    binding: bindingSchema,
    state: z.literal("active"),
  })
  .strict();
const revocationSchema = z
  .object({
    revocation_version: z.literal("spawn.session-revocation.v1"),
    revocation_id: identifier,
    binding: bindingSchema,
    successor_epoch: integer,
  })
  .strict()
  .refine(
    (v) =>
      v.binding.session_epoch < Number.MAX_SAFE_INTEGER &&
      v.successor_epoch === v.binding.session_epoch + 1,
  );
const revocationAckSchema = z
  .object({
    ack_version: z.literal("spawn.session-revocation-ack.v1"),
    revocation_id: identifier,
    binding: bindingSchema,
    successor_epoch: integer,
    state: z.literal("revoked"),
  })
  .strict()
  .refine(
    (v) =>
      v.binding.session_epoch < Number.MAX_SAFE_INTEGER &&
      v.successor_epoch === v.binding.session_epoch + 1,
  );
export type CoreSessionBinding = z.infer<typeof bindingSchema>;
export type SessionEnrollmentIntent = z.infer<typeof enrollmentSchema>;
export type SessionEnrollmentAck = z.infer<typeof enrollmentAckSchema>;
export type SessionRevocationIntent = z.infer<typeof revocationSchema>;
export type SessionRevocationAck = z.infer<typeof revocationAckSchema>;

/** Copy bounded plain JSON data without invoking getters, toJSON or iterators.
 * This is structural validation only, never an authority check. */
export function sessionData(value: unknown, depth = 0): unknown {
  // Depth (8) and keys-per-object (16) alone do not bound the copy: a
  // shared-object DAG inside both caps expands to 16^7 leaves before the
  // schema ever runs. Charge every visited node against one budget far
  // above any legitimate binding/intent (a dozen nodes) and fail closed.
  return copySessionData(value, depth, { remaining: 128 });
}
function copySessionData(
  value: unknown,
  depth: number,
  budget: { remaining: number },
): unknown {
  budget.remaining -= 1;
  assert(budget.remaining >= 0, "INVALID_SESSION_INPUT", 422);
  assert(depth <= 8, "INVALID_SESSION_INPUT", 422);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    assert(value.length <= 512, "INVALID_SESSION_INPUT", 422);
    return value;
  }
  if (typeof value === "number") {
    assert(
      Number.isFinite(value) && !Object.is(value, -0),
      "INVALID_SESSION_INPUT",
      422,
    );
    return value;
  }
  assert(
    typeof value === "object" &&
      value !== null &&
      Object.getPrototypeOf(value) === Object.prototype,
    "INVALID_SESSION_INPUT",
    422,
  );
  const keys = Reflect.ownKeys(value);
  assert(keys.length <= 16, "INVALID_SESSION_INPUT", 422);
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    assert(typeof key === "string", "INVALID_SESSION_INPUT", 422);
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    assert(
      descriptor.enumerable && "value" in descriptor,
      "INVALID_SESSION_INPUT",
      422,
    );
    Object.defineProperty(copy, key, {
      value: copySessionData(descriptor.value, depth + 1, budget),
      enumerable: true,
    });
  }
  return copy;
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(sessionData(value));
  assert(result.success, "INVALID_SESSION_INPUT", 422);
  return result.data;
}
export const sessionBinding = (v: unknown) => parse(bindingSchema, v);
const sessionScope = (v: unknown) => parse(scopeSchema, v);
export const enrollmentIntent = (v: unknown) => parse(enrollmentSchema, v);
export const enrollmentAck = (v: unknown) => parse(enrollmentAckSchema, v);
export const revocationIntent = (v: unknown) => parse(revocationSchema, v);
export const revocationAck = (v: unknown) => parse(revocationAckSchema, v);
export function expectedEnrollmentAck(
  intent: SessionEnrollmentIntent,
): SessionEnrollmentAck {
  return {
    ack_version: "spawn.session-enrollment-ack.v1",
    activation_id: intent.activation_id,
    binding: intent.binding,
    state: "active",
  };
}
export function expectedRevocationAck(
  intent: SessionRevocationIntent,
): SessionRevocationAck {
  return {
    ack_version: "spawn.session-revocation-ack.v1",
    revocation_id: intent.revocation_id,
    binding: intent.binding,
    successor_epoch: intent.successor_epoch,
    state: "revoked",
  };
}

/** A stored fence that no longer parses is corruption, not caller input. */
function storedValue<T>(parse: () => T): T {
  try {
    return parse();
  } catch {
    assert(false, "SESSION_FENCE_CORRUPT", 500);
  }
}

interface FenceRow {
  binding: CoreSessionBinding;
  activation_id: string | null;
  state: "active" | "revoked";
  epoch: number;
  revocation: SessionRevocationIntent | null;
}

/** Owned only by WorkspaceStore, using its exact SQL and transaction fence.
 * No callback, token, wallet proof or provider operation enters this component. */
const observeExistingOnly = Symbol("observe-existing-workspace-fence");

export class WorkspaceSessionFence {
  /** Read retained authority without running the normal constructor's schema
   * initialization. A cold or un-enrolled actor stays completely untouched. */
  static assertExistingWorkspaceSession(
    sql: SqlLike,
    binding: CoreSessionBinding,
    scope: CoreSessionBinding["scope"],
    now: number,
  ): void {
    assert(
      rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_session_fences'").length,
      "SESSION_FENCE_REQUIRED",
      401,
    );
    new WorkspaceSessionFence(sql, observeExistingOnly).assertCurrent(binding, scope, now);
  }
  constructor(private readonly sql: SqlLike, mode?: typeof observeExistingOnly) {
    if (mode === observeExistingOnly) return;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS workspace_session_fences(session_ref TEXT PRIMARY KEY,body TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS workspace_session_actions(action_id TEXT PRIMARY KEY,kind TEXT NOT NULL,body_hash TEXT NOT NULL,ack TEXT NOT NULL)",
    );
  }
  private priorAction(
    kind: "enrollment" | "revocation",
    actionId: string,
    intent: SessionEnrollmentIntent | SessionRevocationIntent,
    ack: SessionEnrollmentAck | SessionRevocationAck,
  ): boolean {
    const prior = rows<{ kind: string; body_hash: string; ack: string }>(
      this.sql,
      "SELECT kind,body_hash,ack FROM workspace_session_actions WHERE action_id=?",
      actionId,
    );
    if (!prior.length) return false;
    assert(
      prior[0].kind === kind && prior[0].body_hash === hash(intent),
      kind === "enrollment"
        ? "SESSION_ENROLLMENT_CONFLICT"
        : "SESSION_REVOCATION_CONFLICT",
      409,
    );
    let parsedAck: unknown;
    try {
      parsedAck = JSON.parse(prior[0].ack);
    } catch {
      assert(false, "SESSION_FENCE_CORRUPT", 500);
    }
    assert(hash(parsedAck) === hash(ack), "SESSION_FENCE_CORRUPT", 500);
    return true;
  }
  private recordAction(
    kind: "enrollment" | "revocation",
    actionId: string,
    intent: SessionEnrollmentIntent | SessionRevocationIntent,
    ack: SessionEnrollmentAck | SessionRevocationAck,
  ): void {
    this.sql.exec(
      "INSERT INTO workspace_session_actions(action_id,kind,body_hash,ack) VALUES(?,?,?,?)",
      actionId,
      kind,
      hash(intent),
      JSON.stringify(ack),
    );
  }
  private read(ref: string): FenceRow | null {
    const found = rows<{ body: string }>(
      this.sql,
      "SELECT body FROM workspace_session_fences WHERE session_ref=?",
      ref,
    );
    if (!found.length) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(found[0].body);
    } catch {
      assert(false, "SESSION_FENCE_CORRUPT", 500);
    }
    assert(
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
      "SESSION_FENCE_CORRUPT",
      500,
    );
    const raw = parsed as FenceRow;
    assert(
      Object.keys(raw).sort().join(",") ===
        "activation_id,binding,epoch,revocation,state",
      "SESSION_FENCE_CORRUPT",
      500,
    );
    const binding = storedValue(() => sessionBinding(raw.binding));
    assert(
      binding.session_ref === ref &&
        Number.isSafeInteger(raw.epoch) &&
        (raw.state === "active" || raw.state === "revoked"),
      "SESSION_FENCE_CORRUPT",
      500,
    );
    if (raw.state === "active") {
      assert(
        raw.epoch === binding.session_epoch &&
          identifier.safeParse(raw.activation_id).success &&
          raw.revocation === null,
        "SESSION_FENCE_CORRUPT",
        500,
      );
    } else {
      const intent = storedValue(() => revocationIntent(raw.revocation));
      assert(
        hash(intent.binding) === hash(binding) &&
          raw.epoch === intent.successor_epoch &&
          (raw.activation_id === null ||
            identifier.safeParse(raw.activation_id).success),
        "SESSION_FENCE_CORRUPT",
        500,
      );
    }
    return { ...raw, binding };
  }
  private write(row: FenceRow): void {
    this.sql.exec(
      "INSERT INTO workspace_session_fences(session_ref,body) VALUES(?,?) ON CONFLICT(session_ref) DO UPDATE SET body=excluded.body",
      row.binding.session_ref,
      JSON.stringify(row),
    );
  }
  install(
    rawIntent: SessionEnrollmentIntent,
    rawScope: CoreSessionBinding["scope"],
    now: number,
  ): SessionEnrollmentAck {
    const intent = enrollmentIntent(rawIntent);
    const scope = sessionScope(rawScope);
    assert(
      hash(intent.binding.scope) === hash(scope),
      "SESSION_SCOPE_MISMATCH",
      403,
    );
    assert(
      Number.isSafeInteger(now) && now >= 0,
      "INVALID_SESSION_INPUT",
      422,
    );
    assert(intent.binding.expires_at_ms > now, "SESSION_EXPIRED", 401);
    const ack = expectedEnrollmentAck(intent);
    const replay = this.priorAction(
      "enrollment",
      intent.activation_id,
      intent,
      ack,
    );
    const prior = this.read(intent.binding.session_ref);
    if (prior?.state === "active") {
      assert(
        hash(prior.binding) === hash(intent.binding) &&
          prior.activation_id === intent.activation_id,
        "SESSION_ENROLLMENT_CONFLICT",
        409,
      );
      assert(replay, "SESSION_FENCE_CORRUPT", 500);
    } else if (prior) {
      // A revoked fence records the successor epoch for the next session
      // generation under this ref. Only that exact epoch, in the revoked
      // binding's scope, may enroll; the revoked epoch itself and any
      // other epoch stay refused.
      assert(
        !replay &&
          intent.binding.session_epoch === prior.epoch &&
          hash(intent.binding.scope) === hash(prior.binding.scope),
        "SESSION_REVOKED",
        401,
      );
      this.write({
        binding: intent.binding,
        activation_id: intent.activation_id,
        state: "active",
        epoch: intent.binding.session_epoch,
        revocation: null,
      });
      this.recordAction("enrollment", intent.activation_id, intent, ack);
    } else {
      assert(!replay, "SESSION_FENCE_CORRUPT", 500);
      this.write({
        binding: intent.binding,
        activation_id: intent.activation_id,
        state: "active",
        epoch: intent.binding.session_epoch,
        revocation: null,
      });
      this.recordAction("enrollment", intent.activation_id, intent, ack);
    }
    const final = this.read(intent.binding.session_ref);
    assert(
      final?.state === "active" &&
        final.activation_id === intent.activation_id &&
        hash(final.binding) === hash(intent.binding) &&
        this.priorAction("enrollment", intent.activation_id, intent, ack),
      "SESSION_FENCE_CORRUPT",
      500,
    );
    return ack;
  }
  revoke(
    rawIntent: SessionRevocationIntent,
    rawScope: CoreSessionBinding["scope"],
  ): SessionRevocationAck {
    const intent = revocationIntent(rawIntent);
    const scope = sessionScope(rawScope);
    assert(
      hash(intent.binding.scope) === hash(scope),
      "SESSION_SCOPE_MISMATCH",
      403,
    );
    const ack = expectedRevocationAck(intent);
    const replay = this.priorAction(
      "revocation",
      intent.revocation_id,
      intent,
      ack,
    );
    const prior = this.read(intent.binding.session_ref);
    if (prior) {
      // An exact recorded replay stays idempotent after the successor
      // generation enrolls: the fence then names the successor binding, but
      // the ledger already proved this intent, and its ack (this epoch is
      // revoked) remains true. Compare the enrolled binding's epoch, not
      // prior.epoch: a revoked row already stores the reserved successor
      // epoch there before any successor enrolls, and that same-generation
      // replay must fall through to the revocation comparison below. A
      // fence still showing this epoch active likewise falls through to
      // the corrupt check.
      if (
        replay &&
        prior.binding.session_epoch > intent.binding.session_epoch &&
        hash(prior.binding.scope) === hash(intent.binding.scope)
      )
        return ack;
      assert(
        hash(prior.binding) === hash(intent.binding),
        "SESSION_REVOCATION_CONFLICT",
        409,
      );
      if (prior.state === "revoked") {
        assert(
          hash(prior.revocation) === hash(intent),
          "SESSION_REVOCATION_CONFLICT",
          409,
        );
        assert(replay, "SESSION_FENCE_CORRUPT", 500);
        return ack;
      }
    }
    assert(!replay, "SESSION_FENCE_CORRUPT", 500);
    this.write({
      binding: intent.binding,
      activation_id: prior?.activation_id ?? null,
      state: "revoked",
      epoch: intent.successor_epoch,
      revocation: intent,
    });
    this.recordAction("revocation", intent.revocation_id, intent, ack);
    const final = this.read(intent.binding.session_ref);
    assert(
      final?.state === "revoked" &&
        hash(final.revocation) === hash(intent) &&
        this.priorAction("revocation", intent.revocation_id, intent, ack),
      "SESSION_FENCE_CORRUPT",
      500,
    );
    return ack;
  }
  assertCurrent(
    rawBinding: CoreSessionBinding,
    rawScope: CoreSessionBinding["scope"],
    now: number,
  ): void {
    const binding = sessionBinding(rawBinding);
    const scope = sessionScope(rawScope);
    assert(hash(binding.scope) === hash(scope), "SESSION_SCOPE_MISMATCH", 403);
    assert(
      Number.isSafeInteger(now) && now >= 0,
      "INVALID_SESSION_INPUT",
      422,
    );
    assert(binding.expires_at_ms > now, "SESSION_EXPIRED", 401);
    this.assertUnrevoked(binding, scope);
  }
  /** Publicity-only durable grant check. Does not restore login or execution. */
  assertUnrevoked(
    rawBinding: CoreSessionBinding,
    rawScope: CoreSessionBinding["scope"],
  ): void {
    const binding = sessionBinding(rawBinding);
    const scope = sessionScope(rawScope);
    assert(hash(binding.scope) === hash(scope), "SESSION_SCOPE_MISMATCH", 403);
    const current = this.read(binding.session_ref);
    assert(current, "SESSION_FENCE_REQUIRED", 401);
    assert(current.state === "active", "SESSION_REVOKED", 401);
    assert(
      current.epoch === binding.session_epoch &&
        hash(current.binding) === hash(binding),
      "SESSION_BINDING_CONFLICT",
      401,
    );
  }
}
