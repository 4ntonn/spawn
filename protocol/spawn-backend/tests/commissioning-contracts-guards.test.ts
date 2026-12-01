import { describe, expect, it } from "vitest";
import {
  artifactManifestSchema,
  quoteSchema,
  termsSchema,
} from "../src/commissioning/contracts";

const HASH = `sha256:${"a".repeat(64)}`;

const baseQuote = {
  schema_version: "commission_quote.v1" as const,
  quote_id: "quote_1",
  version: 1,
  order_id: "order_1",
  terms_hash: HASH,
  price_revision: "price_1",
  charge_max_micro_usd: "300000",
  cost_max_micro_usd: "250000",
  issued_at: 1_000,
  expires_at: 2_000,
};

const baseManifest = {
  schema_version: "commission_manifest.v1" as const,
  order_id: "order_1",
  terms_hash: HASH,
  attempt_id: "att_1",
  executor_agent_id: "agent_1",
  executor_agent_version: 1,
  items: [
    {
      deliverable_name: "report",
      schema: "md_v1",
      artifact_id: "art_1",
      artifact_revision: 1,
      content_hash: HASH,
      byte_length: 128,
      mime_type: "text/markdown",
      license_hash: HASH,
      provenance_hash: HASH,
    },
  ],
  checks: [
    {
      acceptance_test: "includes methodology",
      passed: true,
      evidence_hash: HASH,
    },
  ],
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

describe("commissioning contracts manifest, quote, and trimmed-test guards", () => {
  it("rejects unfunded quotes where cost_max_micro_usd exceeds charge_max_micro_usd without throwing on malformed amounts", () => {
    expect(quoteSchema.safeParse(baseQuote).success).toBe(true);

    const unfunded = quoteSchema.safeParse({
      ...baseQuote,
      charge_max_micro_usd: "200000",
      cost_max_micro_usd: "250000",
    });
    expect(unfunded.success).toBe(false);
    if (!unfunded.success) {
      expect(unfunded.error.issues[0]?.path).toEqual(["cost_max_micro_usd"]);
    }

    for (const bad of ["abc", "1.5", "0", ""]) {
      expect(
        quoteSchema.safeParse({ ...baseQuote, charge_max_micro_usd: bad })
          .success,
      ).toBe(false);
      expect(
        quoteSchema.safeParse({ ...baseQuote, cost_max_micro_usd: bad })
          .success,
      ).toBe(false);
    }
  });

  it("rejects duplicate deliverable_name, duplicate artifact_id, and duplicate acceptance_test checks in artifactManifestSchema", () => {
    expect(artifactManifestSchema.safeParse(baseManifest).success).toBe(true);

    const dupDeliverable = artifactManifestSchema.safeParse({
      ...baseManifest,
      items: [
        baseManifest.items[0],
        { ...baseManifest.items[0], artifact_id: "art_2" },
      ],
    });
    expect(dupDeliverable.success).toBe(false);
    if (!dupDeliverable.success) {
      expect(dupDeliverable.error.issues[0]?.path).toEqual([
        "items",
        1,
        "deliverable_name",
      ]);
    }

    const dupArtifact = artifactManifestSchema.safeParse({
      ...baseManifest,
      items: [
        baseManifest.items[0],
        { ...baseManifest.items[0], deliverable_name: "summary" },
      ],
    });
    expect(dupArtifact.success).toBe(false);
    if (!dupArtifact.success) {
      expect(dupArtifact.error.issues[0]?.path).toEqual([
        "items",
        1,
        "artifact_id",
      ]);
    }

    const dupCheck = artifactManifestSchema.safeParse({
      ...baseManifest,
      checks: [
        baseManifest.checks[0],
        {
          acceptance_test: " includes methodology ",
          passed: false,
          evidence_hash: HASH,
        },
      ],
    });
    expect(dupCheck.success).toBe(false);
    if (!dupCheck.success) {
      expect(dupCheck.error.issues[0]?.path).toEqual([
        "checks",
        1,
        "acceptance_test",
      ]);
    }
  });

  it("rejects whitespace-padded duplicate acceptance_tests in termsSchema", () => {
    expect(termsSchema.safeParse(baseTerms).success).toBe(true);
    const dupTrimmed = termsSchema.safeParse({
      ...baseTerms,
      acceptance_tests: ["includes methodology", " includes methodology "],
    });
    expect(dupTrimmed.success).toBe(false);
  });
});
