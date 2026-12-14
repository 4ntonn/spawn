import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  artifactManifestSchema,
  retainedTermsSchema,
  reviewSchema,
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
  brief: "Analyze dataset A.\nInclude methodology.",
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
      mime_type: "text/markdown; charset=utf-8",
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

describe("commissioning contracts boundedText and mime_type guards", () => {
  it("rejects lone UTF-16 surrogates that would collide under UTF-8 hashing, while accepting valid astral text", () => {
    // Sanity check: lone surrogates otherwise collide with U+FFFD under hash().
    expect(hash("\uD800")).toBe(hash("\uFFFD"));

    for (const bad of ["bad\uD800brief", "bad\uDC00brief", "\uD800"]) {
      expect(termsSchema.safeParse({ ...baseTerms, brief: bad }).success).toBe(false);
      expect(serviceCardSchema.safeParse({ ...baseCard, name: bad }).success).toBe(false);
      expect(
        reviewSchema.safeParse({
          review_id: "rev_1",
          order_id: "order_1",
          manifest_hash: HASH,
          reviewer_agent_id: "rev_agent",
          reviewer_agent_version: 1,
          decision: "approve",
          evidence_hash: HASH,
          reason: bad,
        }).success,
      ).toBe(false);
    }

    // Valid surrogate pair (astral emoji) and multiline brief remain accepted.
    expect(
      termsSchema.safeParse({ ...baseTerms, brief: "Analyze 📊\nLine 2\tindented" })
        .success,
    ).toBe(true);
  });

  it("rejects invisible Unicode format chars (Cf) and C0/C1 control chars in boundedText", () => {
    for (const bad of [
      "\u200b",
      "\u2060",
      "Look \u202e spoofed",
      "Null\u0000byte",
      "Bell\u0007char",
      "Del\u007fchar",
      "C1\u0085ctrl",
    ]) {
      expect(termsSchema.safeParse({ ...baseTerms, brief: bad }).success).toBe(false);
      expect(
        termsSchema.safeParse({ ...baseTerms, acceptance_tests: [bad] }).success,
      ).toBe(false);
    }
  });

  it("accepts ZWNJ/ZWJ script shaping in boundedText (Persian labels, ZWJ emoji)", () => {
    // U+200C (ZWNJ) and U+200D (ZWJ) are Cf, but they are ordinary script
    // shaping in Persian/Arabic writing and inside emoji sequences — not
    // direction overrides or invisible spoofing. A Persian brief, service
    // name or review reason carrying them must parse.
    const persian = "گزارش پژوهش‌گران را تحلیل کن.";
    expect(termsSchema.safeParse({ ...baseTerms, brief: persian }).success).toBe(true);
    expect(
      serviceCardSchema.safeParse({ ...baseCard, name: "گزارش پژوهش‌گران" }).success,
    ).toBe(true);
    expect(
      reviewSchema.safeParse({
        review_id: "rev_1",
        order_id: "order_1",
        manifest_hash: HASH,
        reviewer_agent_id: "rev_agent",
        reviewer_agent_version: 1,
        decision: "approve",
        evidence_hash: HASH,
        reason: "Reviewed by 👩‍💻",
      }).success,
    ).toBe(true);
  });

  it("rejects a boundedText value with no visible content once joiners are stripped", () => {
    // A review reason of only U+200C/U+200D (or joiners wrapped in spaces)
    // has no visible content: the nonblank requirement must still hold with
    // the allowed joiners removed from the validation copy only.
    for (const reason of ["\u200C", "\u200D", " \u200C ", "\u200C\u200D"]) {
      expect(
        reviewSchema.safeParse({
          review_id: "rev_1",
          order_id: "order_1",
          manifest_hash: HASH,
          reviewer_agent_id: "rev_agent",
          reviewer_agent_version: 1,
          decision: "approve",
          evidence_hash: HASH,
          reason,
        }).success,
      ).toBe(false);
    }
    // The original text is stored unchanged when it does parse.
    const parsed = reviewSchema.safeParse({
      review_id: "rev_1",
      order_id: "order_1",
      manifest_hash: HASH,
      reviewer_agent_id: "rev_agent",
      reviewer_agent_version: 1,
      decision: "approve",
      evidence_hash: HASH,
      reason: "گزارش پژوهش‌گران",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.reason).toBe("گزارش پژوهش‌گران");
  });

  it("rejects a boundedText value made only of blank-rendering fillers", () => {
    // U+2800 (Braille blank), U+115F/U+1160/U+3164/U+FFA0 (Hangul fillers)
    // are not Cf, are not stripped by trim(), and render as nothing — so a
    // service name, brief, acceptance test or review reason made only of
    // them has no visible content, the same gap fixed for model labels in
    // #1076/#1078/#1080/#1113. U+115F/U+1160/U+3164/U+FFA0 are
    // Default_Ignorable; U+2800 is not, so both halves need covering.
    const blankOnly = [
      "\u2800",
      "\u115F",
      "\u1160",
      "\u3164",
      "\uFFA0",
      " \u2800 ",
      "\u2800\u115F",
    ];
    for (const bad of blankOnly) {
      expect(
        serviceCardSchema.safeParse({ ...baseCard, name: bad }).success,
        `name ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        termsSchema.safeParse({ ...baseTerms, brief: bad }).success,
        `brief ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        termsSchema.safeParse({ ...baseTerms, acceptance_tests: [bad] }).success,
        `acceptance_tests ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        reviewSchema.safeParse({
          review_id: "rev_1",
          order_id: "order_1",
          manifest_hash: HASH,
          reviewer_agent_id: "rev_agent",
          reviewer_agent_version: 1,
          decision: "approve",
          evidence_hash: HASH,
          reason: bad,
        }).success,
        `reason ${JSON.stringify(bad)}`,
      ).toBe(false);
    }
    // Visible text that merely contains a filler still parses, unchanged.
    const parsed = termsSchema.safeParse({
      ...baseTerms,
      brief: "Analyze \u2800 dataset A.",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.brief).toBe("Analyze \u2800 dataset A.");
    // U+11FF is HANGUL JONGSEONG SSANGNIEUN — a real trailing consonant
    // that renders visibly in isolation, not a filler — so the old
    // nonblank check accepted it and this PR must keep accepting it
    // (dd12m54 review on #1153).
    const consonant = termsSchema.safeParse({
      ...baseTerms,
      brief: "\u11FF",
    });
    expect(consonant.success).toBe(true);
    if (consonant.success)
      expect(consonant.data.brief).toBe("\u11FF");
  });

  it("rejects a boundedText value made only of lone combining marks", () => {
    // A combining mark (Mn/Me) with no base character renders as nothing
    // of its own, is not Default_Ignorable and is not stripped by trim(),
    // so a brief, name, acceptance test or review reason made only of
    // them passed the visible-content check — the same lone-mark gap the
    // conversation-negotiation and offline-conversation visible-text
    // checks already close by stripping Mn/Me from the validation copy.
    for (const bad of ["\u0301", "\u20D0", " \u0301 ", "\u0301\u093C"]) {
      expect(
        termsSchema.safeParse({ ...baseTerms, brief: bad }).success,
        `brief ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        serviceCardSchema.safeParse({ ...baseCard, name: bad }).success,
        `name ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        termsSchema.safeParse({ ...baseTerms, acceptance_tests: [bad] }).success,
        `acceptance_tests ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        reviewSchema.safeParse({
          review_id: "rev_1",
          order_id: "order_1",
          manifest_hash: HASH,
          reviewer_agent_id: "rev_agent",
          reviewer_agent_version: 1,
          decision: "approve",
          evidence_hash: HASH,
          reason: bad,
        }).success,
        `reason ${JSON.stringify(bad)}`,
      ).toBe(false);
    }
    // Visible text carrying combining marks on a base still parses,
    // unchanged.
    const parsed = termsSchema.safeParse({
      ...baseTerms,
      brief: "Cafe\u0301 dataset A.",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.brief).toBe("Cafe\u0301 dataset A.");
    // Retained (pre-guard) terms keep re-reading under the old rule, so a
    // stored lone-mark brief keeps its exact text and digest.
    expect(
      retainedTermsSchema.safeParse({ ...baseTerms, brief: "\u0301" }).success,
    ).toBe(true);
  });

  it("validates RFC 9110 media-type syntax on artifactManifestSchema items[].mime_type", () => {
    for (const good of [
      "text/markdown",
      "application/json",
      "application/vnd.spawn.report+json",
      "text/plain; charset=utf-8",
      'text/plain; charset="utf-8"',
    ]) {
      expect(
        artifactManifestSchema.safeParse({
          ...baseManifest,
          items: [{ ...baseManifest.items[0], mime_type: good }],
        }).success,
        good,
      ).toBe(true);
    }

    for (const bad of [
      "not-a-mime-type",
      "text/plain\r\nX-Injected: 1",
      " text/markdown ",
      "text/",
      "/markdown",
      "text/markdown; bad param",
    ]) {
      expect(
        artifactManifestSchema.safeParse({
          ...baseManifest,
          items: [{ ...baseManifest.items[0], mime_type: bad }],
        }).success,
        bad,
      ).toBe(false);
    }
  });
});
