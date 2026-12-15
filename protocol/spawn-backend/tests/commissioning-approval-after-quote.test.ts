import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  commissionOperationDigest,
  createServiceCard,
  validateCommissionAcceptance,
  validateCommissionQuote,
  validateCommissionTerms,
} from "../src/commissioning/protocol";

const h = (c: string) => "sha256:" + c.repeat(64);
const now = 1_000_000;
const offer = {
  offer_id: "offer_1",
  offer_version: 2,
  agent_id: "agent_contact",
  agent_version: 3,
  enabled: true,
  accepted_input_schema: "brief_v1",
  max_request_bytes: 4096,
  max_run_micro_usd: "500000",
} as never;
const capability = {
  name: "research.cited_findings",
  available: true,
  reason: null,
} as never;
const publication = {
  service_id: "svc_1",
  version: 1,
  room_id: "room_a",
  name: "Cited research",
  description: "Findings from supplied sources only.",
  contact_public_agent_id: "agent_contact",
  capability: "research.cited_findings",
  output_schemas: ["markdown_v1"],
  cancellation_terms_hash: h("c"),
};

describe("commissioning approval issuance", () => {
  it("cannot predate the quote whose operation digest it approves", () => {
    const card = createServiceCard(publication, offer, capability);
    const accepted = validateCommissionTerms(
      {
        schema_version: "work_order.v1",
        order_id: "order_1",
        root_objective_id: "objective_1",
        parent_order_id: null,
        requester_room_id: "room_b",
        submitting_role_id: "role_1",
        recipient_service_id: "svc_1",
        service_card_hash: hash(card),
        capability: "research.cited_findings",
        brief: "Summarize the supplied sources.",
        inputs: [],
        deliverables: [
          { name: "report", schema: "markdown_v1", required: true },
        ],
        acceptance_tests: ["Every claim cites a supplied source."],
        allowed_tools: [],
        model_route_ids: ["route_1"],
        allowed_child_service_ids: [],
        dependency_plan_hash: h("d"),
        execution_policy_hash: h("e"),
        limits: {
          max_micro_usd: "400000",
          max_turns: 4,
          max_tool_calls: 0,
          max_depth: 0,
          max_revisions: 1,
          max_output_bytes: 65536,
          max_input_tokens: 10000,
          max_output_tokens: 4000,
          max_media_duration_ms: 0,
          max_storage_bytes: 0,
          max_concurrent_effects: 1,
        },
        payer: "recipient",
        reservation_scope: "order_lifetime",
        settlement_rule: "verified_usage",
        payer_policy_hash: h("1"),
        export_policy_hash: h("2"),
        retention_policy_hash: h("3"),
        cancellation_terms_hash: h("c"),
        permitted_subprocessor_ids: [],
        partial_delivery_allowed: false,
        independent_review_required: true,
        deadline_at: now + 3_600_000,
      },
      card,
      now,
    );
    const quote = validateCommissionQuote(
      {
        schema_version: "commission_quote.v1",
        quote_id: "quote_1",
        version: 1,
        order_id: "order_1",
        terms_hash: hash(accepted),
        price_revision: "price_1",
        charge_max_micro_usd: "300000",
        cost_max_micro_usd: "250000",
        issued_at: now - 1,
        expires_at: now + 60_000,
      },
      accepted,
      now,
    );
    const digest = commissionOperationDigest(accepted, quote);
    const receipt = (side: "requester" | "recipient", issued_at: number) => ({
      approval_id: side === "requester" ? "app_req" : "app_rec",
      side,
      approver_id: side === "requester" ? "approver_req" : "approver_rec",
      authority_revision: 1,
      grant_epoch: 1,
      operation_digest: digest,
      nonce: side === "requester" ? "nonce_req" : "nonce_rec",
      decision: "approved" as const,
      issued_at,
      expires_at: now + 30_000,
    });
    const current = {
      card,
      terms_hash: hash(accepted),
      grant_epoch: 1,
      requester_approver_id: "approver_req",
      recipient_approver_id: "approver_rec",
      requester_authority_revision: 1,
      recipient_authority_revision: 1,
      revoked: false,
      inputs_authorized: true,
      tools_and_routes_authorized: true,
      payer_authorized: true,
    };
    expect(
      validateCommissionAcceptance(
        accepted,
        quote,
        [receipt("requester", now - 1), receipt("recipient", now - 1)],
        current,
        now,
      ),
    ).toBe(digest);
    for (const receipts of [
      [receipt("requester", now - 2), receipt("recipient", now - 1)],
      [receipt("requester", now - 1), receipt("recipient", now - 2)],
    ]) {
      expect(() =>
        validateCommissionAcceptance(accepted, quote, receipts, current, now),
      ).toThrow("APPROVAL_EXPIRED");
    }
  });
});
