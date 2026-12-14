import { z } from "zod";
import { assert, hash, rows, type SqlLike } from "../common";
import { sessionBinding } from "../session-fence";
import { workDecisionCapabilities } from "./native-work-requirement";
import {
  amount,
  digest,
  key,
  revision,
  type OutsourceRequest,
} from "./owner-approved-outsource-contracts";
import type {
  OutsourceAuthority,
  OutsourceProposal,
} from "./owner-approved-outsource";

type Scope = { owner_id: string; project_id: string };
interface OriginalSource {
  sql: SqlLike;
  principal: Scope;
  room_id: string;
  session?: unknown;
  now(): number;
  /** Recheck ownership, source privacy, room revision and lease under the caller's transaction. */
  room(): { revision: number; kind: string; lease_generation: number };
  /** WorkspaceStore.coordinatorRun + coordinatorModelResult, not an HTTP-provided planning result. */
  capture(run: string): unknown;
}
const goalSchema = z.object({
  goal_id: key,
  room_id: key,
  room_revision: revision,
  quote_hash: digest,
  approval_hash: digest,
  phase: z.enum(["revision_required", "cancelled"]),
  quote: z.object({
    room_revision: revision,
    work_decision_contract: z.object({
      version: z.literal("native_capability_guard_v1"),
      output_contract: z.object({ room_kind: z.enum(["research", "coding"]) }),
    }),
  }),
  commission: z.never().optional(),
  steps: z.array(z.object({ kind: z.string(), run_id: z.string().optional() })),
  work_decision: z.looseObject({
    version: z.literal("spawn.native-work-decision.v1"),
    status: z.literal("approval_required"),
    execution_authority: z.literal("none"),
    next_action: z.literal("review_new_quote"),
    original_quote_hash: digest,
    planning_capture_hash: digest,
    required_capabilities: z
      .array(z.enum(workDecisionCapabilities))
      .min(1)
      .max(4),
  }),
  budget_observation: z.object({
    state: z.literal("closed"),
    cost_held_micro_usd: z.literal("0"),
  }),
});
const executorSchema = z.looseObject({
  service_id: key,
  service_hash: digest,
  room_id: key,
  room_revision: revision,
  pin_hash: digest,
  agent_version: revision,
  output_kind: z.enum(["text", "image", "video", "avatar"]),
  kind: z.string(),
  result_contract: z.never().optional(),
  role_name: z.string().optional(),
  model_selection_id: z.string().min(1).max(256).optional(),
});
const nativePrincipal = z.looseObject({ owner_id: key, project_id: key });
const nativeSession = z.looseObject({ expires_at_ms: revision });
const nativeRecord = z.object({
  commission_id: key,
  revision,
  state: z.string(),
  quote_hash: digest,
  source_room_id: key,
  source_room_revision: revision,
  principal: nativePrincipal,
  session: nativeSession,
  executor: executorSchema,
  brief: z.string().min(1),
  max_budget_micro_usd: amount,
  consent_hash: digest.nullable(),
  delivery_acknowledgement_hash: digest.nullish(),
});
const quotedRecord = nativeRecord.extend({
  state: z.literal("quoted"),
  consent_hash: z.null(),
  delivery_acknowledgement_hash: z.null().optional(),
  execution: z
    .looseObject({
      kind: z.literal("coordinator"),
      brief_hash: digest,
      goal_id: key,
      quote_hash: digest,
      cost_max_micro_usd: amount,
      expires_at_ms: revision,
    })
    .optional(),
  operation: z
    .looseObject({
      operation_kind: z.literal("media"),
      principal: nativePrincipal,
      room_id: key,
      request_hash: digest,
      cost_max_micro_usd: amount,
      charge_max_micro_usd: amount,
      run_limit_micro_usd: amount,
      budget_scope_limit_micro_usd: amount,
      dispatch_by: revision,
    })
    .nullable(),
  media_intent: z
    .looseObject({
      commission_id: key,
      principal: nativePrincipal,
      session: nativeSession,
      executor: executorSchema,
      max_budget_micro_usd: amount,
      expires_at_ms: revision,
      brief: z.string(),
      media_output_kind: z.enum(["image", "video"]).optional(),
      media_references: z.never().optional(),
    })
    .nullish(),
  // These have different consent, funding or export semantics and must use their original entry points.
  delegation: z.never().optional(),
  delegation_partition: z.never().optional(),
  managed_job_funding: z.never().optional(),
  external_child_origin: z.never().optional(),
  external_child_cancellation_only: z.never().optional(),
  connect_request: z.never().optional(),
  connect_child_origin: z.never().optional(),
  connect_result_export: z.never().optional(),
  native_collaboration_origin: z.never().optional(),
  native_art_origin: z.never().optional(),
  native_art_partition: z.never().optional(),
  native_art_proposal: z.never().optional(),
  native_art_media_template: z.never().optional(),
  native_art_funding: z.never().optional(),
  native_child_briefs: z.never().optional(),
  serialized_output_max_bytes: z.never().optional(),
  reference_disclosure: z.never().optional(),
});
const table = (sql: SqlLike, name: string) =>
  rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
    .length === 1;
function nativeCommission(sql: SqlLike, owner: Scope, id: string): unknown {
  if (!table(sql, "core_platform_service_commissions")) return;
  const [row] = rows<{ body: string }>(
    sql,
    "SELECT body FROM core_platform_service_commissions WHERE id=? AND owner=? AND project=?",
    id,
    owner.owner_id,
    owner.project_id,
  );
  return row ? JSON.parse(row.body) : undefined;
}

function readDecision(
  host: OriginalSource,
  input: OutsourceRequest,
): OutsourceAuthority["source"] {
  const {
    sql,
    room_id,
    principal: { owner_id, project_id },
  } = host;
  const room = host.room();
  assert(
    table(sql, "core_coordinator_goals"),
    "OUTSOURCE_DECISION_REQUIRED",
    409,
  );
  const [row] = rows<{ body: string }>(
    sql,
    "SELECT body FROM core_coordinator_goals WHERE goal_id=? AND owner=? AND project=?",
    input.origin_goal_id,
    owner_id,
    project_id,
  );
  const parsed = goalSchema.safeParse(row && JSON.parse(row.body));
  assert(parsed.success, "OUTSOURCE_DECISION_REQUIRED", 409);
  const goal = parsed.data,
    decision = goal.work_decision;
  const planning = goal.steps.find((s) => s.kind === "planning")?.run_id;
  const capture = planning && host.capture(planning);
  const kind = goal.quote.work_decision_contract.output_contract.room_kind;
  assert(
    goal.goal_id === input.origin_goal_id &&
      goal.room_id === room_id &&
      goal.room_revision === room.revision &&
      goal.quote.room_revision === room.revision &&
      room.kind === kind &&
      goal.quote_hash === decision.original_quote_hash &&
      capture &&
      hash(capture) === decision.planning_capture_hash,
    "OUTSOURCE_DECISION_CHANGED",
    409,
  );
  const local =
    kind === "coding" ? "coding.diff_review" : "research.cited_findings";
  const missing = [...new Set(decision.required_capabilities)].filter(
    (cap) => cap !== local,
  );
  assert(
    missing.some((cap) => cap === input.capability),
    "OUTSOURCE_ROUTE_UNAVAILABLE",
    409,
  );
  return {
    owner_id,
    project_id,
    room_id,
    revision: room.revision,
    lease_generation: room.lease_generation,
    origin_goal_id: goal.goal_id,
    decision_hash: hash(decision),
    missing,
  };
}

/** Reads a fresh standalone native quote. A directory estimate, a T08 inquiry
 * or an older work decision can never act as quote, consent or a grant. */
export function readOutsourceOriginals(
  host: OriginalSource,
  input: OutsourceRequest,
) {
  const source = readDecision(host, input);
  const value = quotedRecord.safeParse(
    nativeCommission(host.sql, host.principal, input.commission_id),
  );
  assert(value.success, "OUTSOURCE_QUOTE_MISMATCH", 409);
  const g = value.data;
  const binding = sessionBinding(g.session);
  assert(
    binding.scope.owner_id === g.principal.owner_id &&
      binding.scope.project_id === g.principal.project_id,
    "OUTSOURCE_QUOTE_MISMATCH",
    409,
  );
  const { pin_hash, ...pins } = g.executor;
  const { service_id, service_hash, room_id, model_selection_id } = pins;
  const coordinator = g.execution,
    media = g.media_intent;
  assert(
    g.commission_id === input.commission_id &&
      hash(g.principal) === hash(host.principal) &&
      g.source_room_id === host.room_id &&
      g.source_room_revision === source.revision &&
      hash(g.brief) === input.brief_hash &&
      g.quote_hash === input.quote_hash &&
      (host.session === undefined || hash(g.session) === hash(host.session)) &&
      g.session.expires_at_ms > host.now() &&
      input.room_id === room_id &&
      input.service_id === service_id &&
      input.service_hash === service_hash &&
      pin_hash === hash({ domain: "spawn.platform-room-executor.v1", ...pins }),
    "OUTSOURCE_QUOTE_MISMATCH",
    409,
  );
  const output = media?.media_output_kind ?? pins.output_kind;
  const text =
    input.capability === "coding.diff_review"
      ? "coding"
      : input.capability === "research.cited_findings"
        ? "research"
        : null;
  if (text) {
    // The native coordinator, including its independent review stage, is mandatory.
    assert(
      pins.kind === text &&
        pins.output_kind === "text" &&
        !media &&
        !g.operation &&
        coordinator &&
        coordinator.goal_id !== source.origin_goal_id &&
        coordinator.brief_hash === input.brief_hash,
      "OUTSOURCE_QUOTE_MISMATCH",
      409,
    );
  } else {
    assert(
      !coordinator &&
        g.operation &&
        media &&
        media.brief === g.brief &&
        media.commission_id === g.commission_id &&
        hash(media.principal) === hash(g.principal) &&
        hash(media.executor) === hash(g.executor) &&
        hash(media.session) === hash(binding) &&
        media.max_budget_micro_usd === g.max_budget_micro_usd &&
        hash(g.operation.principal) === hash(g.principal) &&
        g.operation.room_id === room_id &&
        g.operation.dispatch_by <= media.expires_at_ms &&
        g.operation.charge_max_micro_usd === g.operation.cost_max_micro_usd &&
        g.operation.run_limit_micro_usd === g.max_budget_micro_usd &&
        g.operation.budget_scope_limit_micro_usd === g.max_budget_micro_usd &&
        (pins.output_kind === "avatar"
          ? pins.kind === "live_avatar" &&
            pins.role_name === "presenter" &&
            !!media.media_output_kind
          : output === pins.output_kind &&
            ((output === "image" && pins.kind === "art") ||
              (output === "video" && pins.kind === "video"))) &&
        ((output === "image" && input.capability === "art.image_generate") ||
          (output === "video" && input.capability === "video.render")),
      "OUTSOURCE_QUOTE_MISMATCH",
      409,
    );
  }
  const quote_hash = hash({
    schema: "spawn.platform-service-quote.v1",
    principal: g.principal,
    session: g.session,
    source_room_id: g.source_room_id,
    source_room_revision: g.source_room_revision,
    executor_pin_hash: pin_hash,
    ...(coordinator ? { execution: coordinator } : { operation: g.operation }),
    ...(media ? { media_intent_hash: hash(media) } : {}),
    pricing_policy: "original_provider_cost_pass_through",
  });
  const cost_max_micro_usd =
    coordinator?.cost_max_micro_usd ?? g.operation?.cost_max_micro_usd;
  const expiry = coordinator?.expires_at_ms ?? g.operation?.dispatch_by;
  assert(
    quote_hash === g.quote_hash && expiry && cost_max_micro_usd,
    "OUTSOURCE_QUOTE_MISMATCH",
    409,
  );
  const quote: OutsourceAuthority["quote"] = {
    owner_id: source.owner_id,
    project_id: source.project_id,
    commission_id: g.commission_id,
    revision: g.revision,
    state: g.state,
    source_room_id: g.source_room_id,
    source_room_revision: g.source_room_revision,
    service_id,
    service_hash,
    room_id,
    receiver_revision: pins.room_revision,
    executor_pin_hash: pin_hash,
    brief_hash: input.brief_hash,
    quote_hash,
    cost_max_micro_usd,
    max_budget_micro_usd: g.max_budget_micro_usd,
    expires_at_ms: Math.min(expiry, g.session.expires_at_ms),
  };
  return {
    local: { source, quote },
    selection: {
      service_id,
      service_hash,
      ...(model_selection_id ? { model_selection_id } : {}),
    },
  };
}

/** No inference from a successful RPC, an unrelated direct acceptance or
 * a job output alone: require the exact native command and matching record. */
export function nativeOutsourceOutcome(
  sql: SqlLike,
  principal: Scope,
  p: OutsourceProposal,
  key: string,
) {
  if (!table(sql, "commands")) return null;
  const [c] = rows<{ body_hash: string; result: string }>(
    sql,
    "SELECT body_hash,result FROM commands WHERE route=? AND key=?",
    "POST platform-service/accept",
    key,
  );
  const q = p.quote,
    id = q.commission_id;
  if (
    !c ||
    c.body_hash !==
      hash({ id, expected_revision: q.revision, quote_hash: q.quote_hash }) ||
    JSON.parse(c.result)?.commission_id !== id
  )
    return null;
  const value = nativeRecord.safeParse(nativeCommission(sql, principal, id));
  if (!value.success) return null;
  const g = value.data;
  if (
    !g.consent_hash ||
    g.commission_id !== id ||
    hash(g.principal) !== hash(principal) ||
    g.revision <= q.revision ||
    g.quote_hash !== q.quote_hash ||
    g.source_room_id !== q.source_room_id ||
    g.source_room_revision !== q.source_room_revision ||
    g.executor.room_id !== q.room_id ||
    g.executor.room_revision !== q.receiver_revision ||
    g.executor.service_id !== q.service_id ||
    g.executor.service_hash !== q.service_hash ||
    g.executor.pin_hash !== q.executor_pin_hash ||
    g.max_budget_micro_usd !== q.max_budget_micro_usd ||
    hash(g.brief) !== q.brief_hash
  )
    return null;
  switch (g.state) {
    case "delivered":
      return g.delivery_acknowledgement_hash ? ("delivered" as const) : null;
    case "expired":
      return "expired" as const;
    case "cancelled":
      return "cancelled" as const;
    case "failed":
      return "failed" as const;
    case "accepted":
    case "reserving":
    case "paused_credits":
    case "reserved":
    case "claimed":
    case "outcome_unknown":
    case "settled":
    case "cancel_pending":
      return "accepted" as const;
    default:
      return null;
  }
}
