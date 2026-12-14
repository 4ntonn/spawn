import { z } from "zod";
import { roomRoutingCapability } from "./native-work-requirement";

export const key = z.string().regex(/^[A-Za-z0-9_-]{1,160}(?![\s\S])/);
export const digest = z.string().regex(/^sha256:[a-f0-9]{64}(?![\s\S])/);
export const revision = z.int().positive();
export const amount = z.string().regex(/^[1-9][0-9]{0,29}(?![\s\S])/);
export const selection = z.strictObject({
  room_id: key,
  service_id: key,
  service_hash: digest,
});
export const requestSchema = selection.extend({
  origin_goal_id: key,
  capability: roomRoutingCapability,
  commission_id: key,
  quote_hash: digest,
  brief_hash: digest,
  idempotency_key: key,
});
const proposalId = z.string().regex(/^outsource_[a-f0-9]{64}(?![\s\S])/);
export const approvalSchema = z.strictObject({
  action: z.literal("approve"),
  proposal_id: proposalId,
  expected_revision: revision,
  request_hash: digest,
  quote_hash: digest,
  max_budget_micro_usd: amount,
  expires_at_ms: revision,
  idempotency_key: key,
});

const room_id = z.string().regex(/^room_[A-Za-z0-9_-]{1,155}(?![\s\S])/);
export const outsourceAgentCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("propose"),
    room_id,
    request: requestSchema,
  }),
  z.strictObject({
    action: z.literal("status"),
    room_id,
    proposal_id: proposalId,
  }),
  z.strictObject({
    action: z.literal("cancel"),
    room_id,
    proposal_id: proposalId,
    expected_revision: revision,
    request_hash: digest,
    idempotency_key: key,
  }),
]);
export const outsourceOwnerCommand = z.discriminatedUnion("action", [
  ...outsourceAgentCommand.options,
  approvalSchema.extend({ room_id }),
]);
export const outsourceStatus = z.strictObject({
  schema_version: z.literal("spawn.outsource-status.v1"),
  proposal_id: proposalId,
  revision,
  request_hash: digest,
  status: z.enum([
    "approval_required",
    "cancelled",
    "expired",
    "issued",
    "accepted",
    "delivered",
    "failed",
  ]),
  authorizes_charge: z.literal(false),
  expires_at_ms: revision,
  service_id: key,
  service_hash: digest,
  capability: roomRoutingCapability,
});
export type OutsourceRequest = z.infer<typeof requestSchema>;
export type OutsourceAgentCommand = z.infer<typeof outsourceAgentCommand>;
export type OutsourceOwnerCommand = z.infer<typeof outsourceOwnerCommand>;
export type OutsourceStatus = z.infer<typeof outsourceStatus>;
