import { describe, expect, it } from "vitest";
import {
  retainedServiceCardSchema,
  serviceCardSchema,
  termsSchema,
} from "../src/commissioning/contracts";

const HASH = `sha256:${"a".repeat(64)}`;

const baseCard = {
  schema_version: "room_service.v1" as const,
  service_id: "svc_1",
  version: 1,
  room_id: "room_1",
  name: "Research Service",
  description: "Produces verified analyses.",
  contact_public_agent_id: "agent_1",
  offer_id: "offer_1",
  offer_version: 1,
  agent_version: 1,
  capability: "research_v1",
  input_schema: "brief_v1" as const,
  output_schemas: ["md_v1"],
  max_request_bytes: 4096,
  max_run_micro_usd: "10000",
  cancellation_terms_hash: HASH,
  availability: "available" as const,
  unavailable_reason: null,
};

const baseTerms = {
  schema_version: "work_order.v1" as const,
  order_id: "order_1",
  root_objective_id: "obj_1",
  parent_order_id: null,
  requester_room_id: "room_req",
  submitting_role_id: "role_1",
  recipient_service_id: "svc_1",
  service_card_hash: HASH,
  capability: "research_v1",
  brief: "Analyze dataset A.",
  inputs: [],
  deliverables: [{ name: "report", schema: "md_v1", required: true }],
  acceptance_tests: ["includes methodology"],
  allowed_tools: ["read_input"],
  model_route_ids: ["route_1"],
  allowed_child_service_ids: [],
  dependency_plan_hash: HASH,
  execution_policy_hash: HASH,
  limits: {
    max_micro_usd: "1000",
    max_turns: 10,
    max_tool_calls: 20,
    max_depth: 2,
    max_revisions: 2,
    max_output_bytes: 65536,
    max_input_tokens: 10000,
    max_output_tokens: 4000,
    max_media_duration_ms: 0,
    max_storage_bytes: 65536,
    max_concurrent_effects: 1,
  },
  payer: "recipient" as const,
  reservation_scope: "order_lifetime" as const,
  settlement_rule: "verified_usage" as const,
  payer_policy_hash: HASH,
  export_policy_hash: HASH,
  retention_policy_hash: HASH,
  cancellation_terms_hash: HASH,
  permitted_subprocessor_ids: [],
  partial_delivery_allowed: false,
  independent_review_required: false,
  deadline_at: 1_800_000_000_000,
};

// U+0301 COMBINING ACUTE ACCENT (Mn) and U+20D0 COMBINING LEFT HARPOON
// ABOVE (Me): no base character, not Default_Ignorable, survive trim().
const LONE_MARKS = "\u0301\u20D0";

describe("commissioning new-write text of only lone combining marks", () => {
  it("rejects a service card name or description of only lone marks", () => {
    expect(
      serviceCardSchema.safeParse({ ...baseCard, name: LONE_MARKS }).success,
    ).toBe(false);
    expect(
      serviceCardSchema.safeParse({ ...baseCard, description: LONE_MARKS })
        .success,
    ).toBe(false);
  });

  it("rejects a brief or acceptance test of only lone marks", () => {
    expect(
      termsSchema.safeParse({ ...baseTerms, brief: LONE_MARKS }).success,
    ).toBe(false);
    expect(
      termsSchema.safeParse({ ...baseTerms, acceptance_tests: [LONE_MARKS] })
        .success,
    ).toBe(false);
  });

  it("accepts marks on a visible base unchanged, and retained cards keep the prior rule", () => {
    const parsed = serviceCardSchema.parse({
      ...baseCard,
      name: "Cafe\u0301",
    });
    expect(parsed.name).toBe("Cafe\u0301");
    // Retained lifecycle re-reads deliberately keep the pre-guard rule.
    expect(
      retainedServiceCardSchema.safeParse({ ...baseCard, name: LONE_MARKS })
        .success,
    ).toBe(true);
  });
});
