import { describe, expect, it } from "vitest";
import { retainedTermsSchema, termsSchema } from "../src/commissioning/contracts";

const HASH = `sha256:${"a".repeat(64)}`;

function makeTerms(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  };
}

describe("commissioning contracts termsSchema invariants", () => {
  it("accepts valid terms with null or distinct parent_order_id", () => {
    expect(termsSchema.safeParse(makeTerms()).success).toBe(true);
    expect(
      termsSchema.safeParse(makeTerms({ parent_order_id: "order_parent" }))
        .success,
    ).toBe(true);
  });

  it("rejects direct self-parent cycles where parent_order_id equals order_id", () => {
    const res = termsSchema.safeParse(
      makeTerms({ order_id: "order_1", parent_order_id: "order_1" }),
    );
    expect(res.success).toBe(false);
  });

  it("rejects zero, malformed, and oversized max_micro_usd cleanly", () => {
    for (const bad of ["0", "abc", "-5", "01", "1".repeat(31)]) {
      const base = makeTerms();
      const res = termsSchema.safeParse({
        ...base,
        limits: { ...base.limits, max_micro_usd: bad },
      });
      expect(res.success, bad).toBe(false);
    }
  });
  it("rejects authorized child services when max_depth forbids child orders", () => {
    const base = makeTerms();
    expect(
      termsSchema.safeParse({
        ...base,
        allowed_child_service_ids: ["svc_child"],
        limits: { ...base.limits, max_depth: 0 },
      }).success,
    ).toBe(false);
    expect(
      termsSchema.safeParse({
        ...base,
        limits: { ...base.limits, max_depth: 0 },
      }).success,
    ).toBe(true);
    expect(
      termsSchema.safeParse({
        ...base,
        allowed_child_service_ids: ["svc_child"],
      }).success,
    ).toBe(true);
  });
  it("keeps retained depth-zero child allowances readable without changing their terms", () => {
    const base = makeTerms();
    const retained = {
      ...base,
      allowed_child_service_ids: ["svc_child"],
      limits: { ...base.limits, max_depth: 0 },
    };
    expect(termsSchema.safeParse(retained).success).toBe(false);
    expect(retainedTermsSchema.parse(retained)).toEqual(retained);
  });

});
