import { hash } from "../src/common";
import type { OutsourceAuthority } from "../src/core/owner-approved-outsource";
export const route = {
  room_id: "room_target",
  service_id: "latch-03",
  service_hash: hash("reviewed service"),
};
export const request = {
  origin_goal_id: "goal_a",
  idempotency_key: "request-one",
  capability: "coding.diff_review",
  ...route,
  commission_id: "quote_a",
  quote_hash: hash("quote"),
  brief_hash: hash("review this proposed diff"),
} as const;
export const current: OutsourceAuthority = {
  now_ms: 1000,
  source: {
    owner_id: "owner_a",
    project_id: "project_a",
    room_id: "room_a",
    revision: 2,
    lease_generation: 1,
    origin_goal_id: "goal_a",
    decision_hash: hash("approval required"),
    missing: ["coding.diff_review"],
  },
  receiver: {
    room_id: route.room_id,
    revision: 8,
    lease_generation: 1,
    admission_revision: 3,
    accepts_requests: true,
  },
  routes: [
    { ...route, quote_required: true, capabilities: [request.capability] },
  ],
  quote: {
    ...route,
    commission_id: request.commission_id,
    revision: 1,
    state: "quoted",
    owner_id: "owner_a",
    project_id: "project_a",
    source_room_id: "room_a",
    source_room_revision: 2,
    receiver_revision: 8,
    executor_pin_hash: hash("native pin"),
    brief_hash: request.brief_hash,
    quote_hash: request.quote_hash,
    cost_max_micro_usd: "45",
    max_budget_micro_usd: "50",
    expires_at_ms: 4000,
  },
};
