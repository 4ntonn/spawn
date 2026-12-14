import { z } from "zod";
import { assert, hash } from "../common";
import { roomRoutingCapability } from "./native-work-requirement";

import {
  key,
  digest,
  revision,
  amount,
  selection,
  requestSchema,
  approvalSchema,
} from "./owner-approved-outsource-contracts";

const scope = { owner_id: key, project_id: key };
const room = { room_id: key, revision, lease_generation: revision };
const authoritySchema = z.strictObject({
  now_ms: z.int().nonnegative(),
  source: z.strictObject({
    ...scope,
    ...room,
    origin_goal_id: key,
    decision_hash: digest,
    missing: z.array(roomRoutingCapability).min(1).max(5).refine(v => new Set(v).size === v.length),
  }),
  receiver: z.strictObject({
    ...room,
    admission_revision: revision,
    accepts_requests: z.boolean(),
  }),
  routes: z
    .array(
      selection.extend({
        quote_required: z.literal(true),
        capabilities: z.array(roomRoutingCapability).min(1).max(5).refine(v => new Set(v).size === v.length),
      }),
    )
    .max(256),
  quote: selection.extend({
    ...scope,
    commission_id: key,
    revision,
    state: z.string(),
    source_room_id: key,
    source_room_revision: revision,
    receiver_revision: revision,
    executor_pin_hash: digest,
    brief_hash: digest,
    quote_hash: digest,
    cost_max_micro_usd: amount,
    max_budget_micro_usd: amount,
    expires_at_ms: revision,
  }),
});

/** Server-only projection of the current unmet decision, room leases,
 * selectRoomRoutes and the private native commission. Not an HTTP input. */
export type OutsourceAuthority = z.infer<typeof authoritySchema>;
export type OutsourceProposal = ReturnType<typeof createOutsourceProposal>;
export type OutsourceApproval = z.infer<typeof approvalSchema>;

export function outsourceProposalId(
  source: Pick<
    OutsourceAuthority["source"],
    "owner_id" | "project_id" | "room_id"
  >,
  key: string,
) {
  return (
    "outsource_" +
    hash([source.owner_id, source.project_id, source.room_id, key]).slice(7)
  );
}

export function createOutsourceProposal(
  raw: unknown,
  current: OutsourceAuthority,
) {
  const input = requestSchema.safeParse(raw);
  assert(input.success, "INVALID_OUTSOURCE_REQUEST", 422);
  const request = input.data;
  const authority = authoritySchema.safeParse(current);
  assert(authority.success, "OUTSOURCE_AUTHORITY_UNAVAILABLE", 409);
  const { source, receiver, routes, quote, now_ms } = authority.data;
  const matches = routes.filter((r) => r.service_id === request.service_id);
  assert(
    source.origin_goal_id === request.origin_goal_id &&
      matches.length === 1 &&
      matches[0].room_id === request.room_id &&
      matches[0].service_hash === request.service_hash &&
      matches[0].capabilities.includes(request.capability) &&
      source.missing.includes(request.capability) &&
      source.room_id !== receiver.room_id &&
      receiver.room_id === request.room_id &&
      receiver.accepts_requests,
    "OUTSOURCE_ROUTE_UNAVAILABLE",
    409,
  );
  assert(
    quote.state === "quoted" &&
      quote.commission_id === request.commission_id &&
      quote.owner_id === source.owner_id &&
      quote.project_id === source.project_id &&
      quote.source_room_id === source.room_id &&
      quote.source_room_revision === source.revision &&
      quote.room_id === receiver.room_id &&
      quote.receiver_revision === receiver.revision &&
      quote.service_id === request.service_id &&
      quote.service_hash === request.service_hash &&
      quote.brief_hash === request.brief_hash &&
      quote.quote_hash === request.quote_hash &&
      BigInt(quote.cost_max_micro_usd) <= BigInt(quote.max_budget_micro_usd),
    "OUTSOURCE_QUOTE_MISMATCH",
    409,
  );
  assert(now_ms < quote.expires_at_ms, "OUTSOURCE_EXPIRED", 409);
  const proposal_id = outsourceProposalId(source, request.idempotency_key);
  const proposal = {
    schema_version: "spawn.owner-approved-outsource.v1",
    proposal_id,
    revision: 1,
    status: "approval_required",
    authorizes_charge: false,
    request,
    source,
    receiver,
    quote,
  } as const;
  return { ...proposal, request_hash: hash(proposal) };
}

/** Return only the exact native accept binding. The caller must consume this
 * decision once in the owner journal. Native admission and Bank remain final. */
export function authorizeOutsourceHandoff(
  proposal: OutsourceProposal,
  raw: unknown,
  current: OutsourceAuthority,
  authenticatedOwnerId: string,
) {
  const parsed = approvalSchema.safeParse(raw);
  assert(parsed.success, "OUTSOURCE_APPROVAL_REQUIRED", 422);
  const approval = parsed.data;
  const fresh = createOutsourceProposal(proposal.request, current);
  assert(
    authenticatedOwnerId === fresh.source.owner_id,
    "OUTSOURCE_OWNER_REQUIRED",
    403,
  );
  assert(
    hash(fresh) === hash(proposal) &&
      approval.proposal_id === fresh.proposal_id &&
      approval.expected_revision === fresh.revision &&
      approval.request_hash === fresh.request_hash &&
      approval.quote_hash === fresh.quote.quote_hash,
    "OUTSOURCE_STALE_PROPOSAL",
    409,
  );
  assert(
    approval.max_budget_micro_usd === fresh.quote.max_budget_micro_usd,
    "OUTSOURCE_BUDGET_MISMATCH",
    409,
  );
  assert(
    approval.expires_at_ms <= fresh.quote.expires_at_ms &&
      approval.expires_at_ms > current.now_ms,
    "OUTSOURCE_EXPIRED",
    409,
  );
  return {
    commission_id: fresh.quote.commission_id,
    expected_revision: fresh.quote.revision,
    quote_hash: fresh.quote.quote_hash,
    approval_hash: hash({ owner_id: authenticatedOwnerId, approval }),
    expires_at_ms: approval.expires_at_ms,
  };
}
