import { z } from "zod";
import { bytes } from "../common";
import {
  evidenceHash,
  identifier,
  microUsd,
} from "../compute-credit-contracts";

// Additive protocol only. These schemas confer no authorization and are not routed.
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
// U+200C (ZWNJ) and U+200D (ZWJ) are Cf, but ordinary script shaping
// in Persian/Arabic writing and inside emoji sequences — not spoofing.
const FORBIDDEN_TEXT_CHARS = /(?![\u200C\u200D])[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
const MIME_TYPE_PATTERN =
  /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:[ \t]*;[ \t]*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[^"\r\n\\]*"))*$/;

const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{Mn}\p{Me}]/gu;
const boundedText = (max: number) =>
  z
    .string()
    .min(1)
    .refine(
      (v) =>
        // Nonblank means visible content: strip the allowed joiners and
        // blank-rendering fillers from the validation copy only, so a value
        // of only U+200C/U+200D (or joiners wrapped in spaces) is still
        // blank — as is a value of only U+2800 (Braille blank) or Hangul
        // fillers (U+115F/U+1160/U+3164/U+FFA0), which trim() does not
        // strip and which render as nothing. Default_Ignorable covers
        // U+200C/U+200D/U+115F/U+1160/U+3164/U+FFA0; U+2800 is not in
        // that property and is listed explicitly. U+11FF is NOT stripped:
        // it is HANGUL JONGSEONG SSANGNIEUN, a real trailing consonant
        // that renders visibly in isolation, so a value of only U+11FF
        // has visible content. Non-spacing/enclosing marks (Mn/Me) are
        // stripped too: a value of only lone combining marks has no base
        // character and names nothing, while marks on a visible base keep
        // that base. Spacing marks (Mc) render on their own and stay. The
        // original text is returned and stored unchanged.
        v.replace(BLANK_RENDERING, "").trim().length > 0 &&
        !LONE_SURROGATE.test(v) &&
        !FORBIDDEN_TEXT_CHARS.test(v) &&
        bytes(v) <= max,
    );

// The text rule the prior writer enforced: trim-only nonblank, plus the
// lone-surrogate, forbidden-char and byte-size checks. A value of only
// blank-rendering fillers (U+2800, U+115F/U+1160, ...) parsed under it, so
// retained cards and terms may carry those values. Lifecycle re-reads
// use this rule to preserve their exact text and digest; new writes use
// the stricter `boundedText`.
const retainedBoundedText = (max: number) =>
  z
    .string()
    .min(1)
    .refine(
      (v) =>
        v.replace(/[\u200C\u200D]/g, "").trim().length > 0 &&
        !LONE_SURROGATE.test(v) &&
        !FORBIDDEN_TEXT_CHARS.test(v) &&
        bytes(v) <= max,
    );
const mimeType = boundedText(200).refine((v) => MIME_TYPE_PATTERN.test(v));
const uniqueIds = (max: number) =>
  z
    .array(identifier)
    .max(max)
    .refine((v) => new Set(v).size === v.length);
const POSITIVE_MICRO_PATTERN = /^[1-9][0-9]{0,29}$/;
const positiveMicro = microUsd.refine((v) => POSITIVE_MICRO_PATTERN.test(v));

/** Owner-approved public data only; private roster, context and principals are absent. */
const serviceCardObject = (text: (max: number) => z.ZodType<string>) =>
  z.object({
    schema_version: z.literal("room_service.v1"),
    service_id: identifier,
    version: revision,
    room_id: identifier,
    name: text(400),
    description: text(2000),
    contact_public_agent_id: identifier,
    offer_id: identifier,
    offer_version: revision,
    agent_version: revision,
    capability: identifier,
    input_schema: z.literal("brief_v1"),
    output_schemas: uniqueIds(16).refine((v) => v.length > 0),
    max_request_bytes: z.number().int().min(100).max(16384),
    max_run_micro_usd: positiveMicro,
    cancellation_terms_hash: evidenceHash,
    availability: z.enum(["available", "unavailable"]),
    unavailable_reason: identifier.nullable(),
  })
  .strict()
  .refine(
    (v) => (v.availability === "available") === (v.unavailable_reason === null),
  );

export const serviceCardSchema = serviceCardObject(boundedText);

/** Authoritative retained cards keep their original text and hash. New card
 * publication still uses the strict serviceCardSchema above. */
export const retainedServiceCardSchema = serviceCardObject(retainedBoundedText);

export const inputReferenceSchema = z
  .object({
    artifact_id: identifier,
    revision,
    content_hash: evidenceHash,
    export_grant_id: identifier,
    export_grant_epoch: revision,
    license_hash: evidenceHash,
    classification: z.enum(["public", "private"]),
  })
  .strict();

// One acceptance test listed twice is one test, however it is padded
// with blank rendering: the duplicate key strips blank-rendering
// padding (the allowed joiners, Hangul/Braille fillers, whitespace and
// format controls) at the edges and beside interior whitespace, where
// it joins and renders nothing. A joiner between two letters (as in
// Persian/Arabic text) is kept, so genuinely different tests stay
// distinct. A compatibility respelling (fullwidth letters, a circled
// digit, a vulgar fraction, a keycap) or a different internal
// whitespace run renders as the same test too, like the room
// question/heading duplicate keys, so NFKC folds it onto the plain
// spelling; case stays distinct. Stored text is unchanged.
// New-write only: retained terms keep the prior trim-only duplicate
// key (see termsObject below).
const ACCEPTANCE_TEST_BLANK_RENDERING =
  "[\\p{Default_Ignorable_Code_Point}\\u2800\\p{Cc}\\uFFF9-\\uFFFB\\u{13430}-\\u{1343F}]";
const acceptanceTestKey = (value: string): string =>
  value
    .replace(new RegExp(`${ACCEPTANCE_TEST_BLANK_RENDERING}+(?=\\p{White_Space})`, "gu"), "")
    .replace(new RegExp(`(?<=\\p{White_Space})${ACCEPTANCE_TEST_BLANK_RENDERING}+`, "gu"), "")
    .replace(
      /^[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]+|[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]+$/gu,
      "",
    )
    // Narrow the fold so different quantities stay different tests,
    // like duplicateTextKey in backrooms/check.mjs: a vulgar fraction
    // directly after a digit is a mixed number (1\u00BD is one and a
    // half, not 11/2), so mark the whole-number boundary NFKC would
    // erase, and a superscript or subscript is not its baseline
    // character (x\u00B2 is not x\u2082 or x2), so mark its position.
    // The private-use marks are stripped from the input first so
    // literal text cannot forge them; a standalone fraction still
    // folds to 1/2.
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC")
    // The division slash U+2215 reads as the plain slash, like the
    // fraction slash U+2044 NFKC leaves in a vulgar fraction.
    .replace(/[\u2044\u2215]/gu, "/")
    // U+FEFF and U+034F render as nothing word-internally (and are
    // not shaping joiners), so strip them before the whitespace
    // collapse would turn U+FEFF into a word break.
    .replace(/[\ufe0e\ufe0f\u20e3\ufeff\u034f]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

// A term field's text rule depends on which side of the new-write boundary
// the value crosses: new work orders go through `boundedText` (visible
// content required), while terms the prior writer already accepted are
// re-read through `retainedBoundedText` (the pre-guard rule). The two
// schemas are otherwise identical, so a retained term keeps its exact text
// — and its digest — through the whole lifecycle (rndrntwrk review on
// #1153). `text` is the rule for the field.
const termsObject = (
  text: (max: number) => z.ZodType<string>,
  acceptanceTestDuplicateKey: (value: string) => string = (value) =>
    value.trim(),
) =>
  z
  .object({
    schema_version: z.literal("work_order.v1"),
    order_id: identifier,
    root_objective_id: identifier,
    parent_order_id: identifier.nullable(),
    requester_room_id: identifier,
    submitting_role_id: identifier,
    recipient_service_id: identifier,
    service_card_hash: evidenceHash,
    capability: identifier,
    brief: text(16384),
    inputs: z.array(inputReferenceSchema).max(32),
    deliverables: z
      .array(
        z
          .object({
            name: identifier,
            schema: identifier,
            required: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(16),
    acceptance_tests: z.array(text(2000)).min(1).max(32),
    allowed_tools: uniqueIds(32),
    model_route_ids: uniqueIds(16).refine((v) => v.length > 0),
    allowed_child_service_ids: uniqueIds(16),
    dependency_plan_hash: evidenceHash,
    execution_policy_hash: evidenceHash,
    limits: z
      .object({
        max_micro_usd: positiveMicro,
        max_turns: z.number().int().min(1).max(1000),
        max_tool_calls: z.number().int().min(0).max(10000),
        max_depth: z.number().int().min(0).max(32),
        max_revisions: z.number().int().min(0).max(100),
        max_output_bytes: z
          .number()
          .int()
          .positive()
          .max(Number.MAX_SAFE_INTEGER),
        max_input_tokens: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER),
        max_output_tokens: z
          .number()
          .int()
          .positive()
          .max(Number.MAX_SAFE_INTEGER),
        max_media_duration_ms: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER),
        max_storage_bytes: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER),
        max_concurrent_effects: z.number().int().min(1).max(1000),
      })
      .strict(),
    // V1 retains the established recipient-funded model. Sponsorship needs a new contract.
    payer: z.literal("recipient"),
    reservation_scope: z.literal("order_lifetime"),
    settlement_rule: z.literal("verified_usage"),
    payer_policy_hash: evidenceHash,
    export_policy_hash: evidenceHash,
    retention_policy_hash: evidenceHash,
    cancellation_terms_hash: evidenceHash,
    permitted_subprocessor_ids: uniqueIds(32),
    partial_delivery_allowed: z.boolean(),
    independent_review_required: z.boolean(),
    deadline_at: time,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.parent_order_id === v.order_id)
      ctx.addIssue({
        code: "custom",
        path: ["parent_order_id"],
        message: "Order cannot be its own parent",
      });
    if (new Set(v.inputs.map((x) => x.artifact_id)).size !== v.inputs.length)
      ctx.addIssue({ code: "custom", message: "Duplicate input" });
    if (
      new Set(v.deliverables.map((x) => x.name)).size !== v.deliverables.length
    )
      ctx.addIssue({ code: "custom", message: "Duplicate deliverable" });
    if (!v.deliverables.some((x) => x.required))
      ctx.addIssue({
        code: "custom",
        message: "A required deliverable is necessary",
      });
    if (
      new Set(v.acceptance_tests.map(acceptanceTestDuplicateKey)).size !==
      v.acceptance_tests.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["acceptance_tests"],
        message: "Duplicate acceptance test",
      });
  });

export const termsSchema = termsObject(boundedText, acceptanceTestKey).superRefine((v, ctx) => {
  if (v.limits.max_tool_calls === 0 && v.allowed_tools.length > 0)
    ctx.addIssue({
      code: "custom",
      path: ["allowed_tools"],
      message: "Allowed tools require a positive max_tool_calls",
    });
  if (v.limits.max_depth === 0 && v.allowed_child_service_ids.length > 0)
      ctx.addIssue({
        code: "custom",
        path: ["allowed_child_service_ids"],
        message: "Child services require a positive max_depth",
      });
});

/** Read variant of the terms for lifecycle re-reads (quote, digest,
acceptance, manifest, review): retained terms keep decoding with their
exact original text. Writes use the strict `termsSchema` above. */
export const retainedTermsSchema = termsObject(retainedBoundedText);

// The quote shape without the funding refine below, for
// validateCommissionQuote / commissionOperationDigest: they parse
// this shape so the UNFUNDED_QUOTE (409) assert keeps firing with
// its established code instead of COMMISSION_CONTRACT_INVALID.
export const quoteBaseSchema = z
  .object({
    schema_version: z.literal("commission_quote.v1"),
    quote_id: identifier,
    version: revision,
    order_id: identifier,
    terms_hash: evidenceHash,
    price_revision: identifier,
    charge_max_micro_usd: positiveMicro,
    cost_max_micro_usd: positiveMicro,
    issued_at: time,
    expires_at: time,
  })
  .strict()
  .refine((v) => v.expires_at > v.issued_at);

export const quoteSchema = quoteBaseSchema.refine((v) => {
    // validateCommissionQuote refuses a below-cost quote as
    // UNFUNDED_QUOTE (recipient-funded v1 authorizes no sponsorship),
    // and reserveInput already carries the same bound; a quote parsed
    // or digested through this schema alone must not accept one.
    if (
      !/^[1-9][0-9]*$/.test(v.charge_max_micro_usd) ||
      !/^[1-9][0-9]*$/.test(v.cost_max_micro_usd)
    )
      return true;
    return BigInt(v.cost_max_micro_usd) <= BigInt(v.charge_max_micro_usd);
});

/** Internal authority receipts, never accepted directly from browser bodies. */
export const acceptanceSchema = z
  .object({
    approval_id: identifier,
    side: z.enum(["requester", "recipient"]),
    approver_id: identifier,
    operation_digest: evidenceHash,
    authority_revision: revision,
    grant_epoch: revision,
    nonce: identifier,
    decision: z.literal("approved"),
    issued_at: time,
    expires_at: time,
  })
  .strict()
  .refine((v) => v.expires_at > v.issued_at);

// The object shape without the uniqueness refine below, for
// validateCandidateManifest: it parses this shape so its own
// MANIFEST_DUPLICATE / CHECK_DUPLICATE asserts keep firing with
// their established codes instead of COMMISSION_CONTRACT_INVALID.
export const artifactManifestBaseSchema = z
  .object({
    schema_version: z.literal("commission_manifest.v1"),
    order_id: identifier,
    terms_hash: evidenceHash,
    attempt_id: identifier,
    executor_agent_id: identifier,
    executor_agent_version: revision,
    items: z
      .array(
        z
          .object({
            deliverable_name: identifier,
            schema: identifier,
            artifact_id: identifier,
            artifact_revision: revision,
            content_hash: evidenceHash,
            byte_length: z
              .number()
              .int()
              .nonnegative()
              .max(Number.MAX_SAFE_INTEGER),
            mime_type: mimeType,
            license_hash: evidenceHash,
            provenance_hash: evidenceHash,
          })
          .strict(),
      )
      .min(1)
      .max(32),
    checks: z
      .array(
        z
          .object({
            // Repeats a terms acceptance test verbatim, so a retained
            // (pre-guard) test string keeps flowing through the manifest;
            // a blank-only check can only ever match a retained term's
            // test, never a new one (new terms cannot carry blank tests).
            acceptance_test: retainedBoundedText(2000),
            passed: z.boolean(),
            evidence_hash: evidenceHash,
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict();

export const artifactManifestSchema = artifactManifestBaseSchema.refine(
    // validateCandidateManifest refuses these as MANIFEST_DUPLICATE /
    // CHECK_DUPLICATE: one deliverable delivered twice, one artifact
    // delivering two deliverables, or one acceptance test checked
    // twice leaves which entry the review judged ambiguous, so the
    // schema alone must not accept them either. Acceptance tests
    // compare trimmed, as work-order uniqueness does: the stored
    // text and exact terms match stay verbatim.
    (manifest) =>
      new Set(manifest.items.map((item) => item.deliverable_name)).size ===
        manifest.items.length &&
      new Set(manifest.items.map((item) => item.artifact_id)).size ===
        manifest.items.length &&
      new Set(manifest.checks.map((check) => check.acceptance_test.trim())).size ===
        manifest.checks.length,
);

export const reviewSchema = z
  .object({
    review_id: identifier,
    order_id: identifier,
    manifest_hash: evidenceHash,
    reviewer_agent_id: identifier,
    reviewer_agent_version: revision,
    decision: z.enum(["approve", "request_changes", "reject"]),
    evidence_hash: evidenceHash,
    reason: boundedText(4000),
  })
  .strict();

export type RoomServiceCard = z.infer<typeof serviceCardSchema>;
export type CommissionTerms = z.infer<typeof termsSchema>;
export type CommissionQuote = z.infer<typeof quoteSchema>;
export type CommissionAcceptance = z.infer<typeof acceptanceSchema>;
export type CommissionManifest = z.infer<typeof artifactManifestSchema>;
export type CommissionReview = z.infer<typeof reviewSchema>;

/** Do not add these values to legacy WorkRequestState. */
export type WorkOrderPhase =
  | "draft"
  | "requested"
  | "needs_input"
  | "quoted"
  | "approval_pending"
  | "accepted"
  | "reserve_pending"
  | "reserved"
  | "queued"
  | "executing"
  | "input_pending"
  | "approval_pending_execution"
  | "review_pending"
  | "revision_requested"
  | "delivering"
  | "delivered"
  | "blocked"
  | "cancel_pending"
  | "cancelled"
  | "rejected"
  | "expired"
  | "failed";
export interface CommissionStatus {
  phase: WorkOrderPhase;
  transport: "none" | "pending" | "delivered" | "failed";
  authorization: "pending" | "active" | "revoked";
  budget:
    | "none"
    | "reserve_pending"
    | "held"
    | "unknown"
    | "settlement_pending"
    | "settled"
    | "release_pending"
    | "released";
  review: "none" | "pending" | "approved" | "changes_requested" | "rejected";
}
