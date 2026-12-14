import { describe, expect, it } from "vitest";
import { retainedTermsSchema, termsSchema } from "../src/commissioning/contracts";

const HASH = `sha256:${"a".repeat(64)}`;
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

// One acceptance test listed twice is one test. The duplicate key already
// strips blank-rendering padding; a compatibility respelling (fullwidth
// letters, a circled digit, a vulgar fraction, a keycap) or a different
// internal whitespace run renders as the same test too, like the room
// question/heading and limitations duplicate keys. Case stays distinct,
// and retained terms keep the prior trim-only key.
describe("acceptance test duplicate key folds compatibility spellings", () => {
  it("rejects respelled duplicates in new terms", () => {
    for (const acceptance_tests of [
      ["includes methodology", "ｉｎｃｌｕｄｅｓ ｍｅｔｈｏｄｏｌｏｇｙ"],
      ["includes  methodology", "includes\tmethodology"],
      ["covers part 1/2", "covers part ½"],
      ["covers part 1", "covers part 1️⃣"],
      ["covers part 1", "covers part ①"],
      ["cafe\u0301 check", "café check"],
      // A circled or keycap whole digit is still a mixed number, the
      // division slash U+2215 reads as the plain slash, and a
      // word-internal U+FEFF/U+034F renders as nothing.
      ["finishes within 1\u00BD hours", "finishes within \u2460\u00BD hours"],
      ["finishes within 1\u00BD hours", "finishes within 1\ufe0f\u20e3\u00BD hours"],
      ["covers part 1/2", "covers part 1\u22152"],
      ["includes methodology", "incl\ufeffudes methodology"],
      ["includes methodology", "incl\u034fudes methodology"],
    ]) {
      const result = termsSchema.safeParse({ ...baseTerms, acceptance_tests });
      expect(result.success, JSON.stringify(acceptance_tests)).toBe(false);
      if (!result.success)
        expect(
          result.error.issues.some(
            (issue) =>
              issue.message === "Duplicate acceptance test" &&
              issue.path.join(".") === "acceptance_tests",
          ),
        ).toBe(true);
    }
  });

  it("keeps case-distinct and genuinely different tests, and retained terms unchanged", () => {
    expect(
      termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: ["Includes methodology", "includes methodology"],
      }).success,
    ).toBe(true);
    expect(
      termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: ["includes methodology", "cites sources"],
      }).success,
    ).toBe(true);
    // A mixed number keeps its whole-number boundary and a
    // superscript is not a subscript: NFKC alone would expand
    // 1\u00BD to 11\u20442 and fold x\u00B2 and x\u2082 both to x2,
    // rejecting different quantities as one test.
    expect(
      termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: [
          "finishes within 1\u00BD hours",
          "finishes within 11/2 hours",
          "area is x\u00B2",
          "area is x\u2082",
        ],
      }).success,
    ).toBe(true);
    expect(
      termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: [
          "finishes within \u2460\u00BD hours",
          "finishes within 11/2 hours",
        ],
      }).success,
    ).toBe(true);
    // Superscript modifier letters keep their position: A\u1d40A
    // (transpose times A) is not ATA, and e\u02e3 is not ex. Circled
    // zero is a whole digit: \u2460\u24ea\u00BD is 10\u00BD, not 101/2.
    expect(
      termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: [
          "Compute A\u1d40A",
          "Compute ATA",
          "Evaluate e\u02e3",
          "Evaluate ex",
          "finishes within \u2460\u24ea\u00BD hours",
          "finishes within 101/2 hours",
        ],
      }).success,
    ).toBe(true);
    expect(
      termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: [
          "finishes within \u2460\u24ea\u00BD hours",
          "finishes within 10\u00BD hours",
        ],
      }).success,
    ).toBe(false);
    expect(
      retainedTermsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: ["includes methodology", "ｉｎｃｌｕｄｅｓ ｍｅｔｈｏｄｏｌｏｇｙ"],
      }).success,
    ).toBe(true);
  });
});
