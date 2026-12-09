import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/core/research-exchange.mjs";
// @ts-expect-error -- untyped ESM module
import { ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA, isReviewAutomation, planAutomaticReview, verifyAutomaticCandidate } from "../src/core/private-engineering-automation.mjs";

const hash = (text: string) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const HEX = "a".repeat(64);
const GIT = "b".repeat(40);

function makeFixture() {
  const coordinator = {
    owner_id: "coord_owner",
    project_id: "coord_proj",
    room_id: "coord_room",
    installation_id: "coord_inst",
    bot_id: "coord_bot",
    client_id: "coord_client",
    grant_epoch: 1,
    room_policy_revision: 1,
  };
  const executor = {
    owner_id: "eng_owner",
    project_id: "eng_proj",
    room_id: "eng_room",
    installation_id: "exec_inst",
    bot_id: "exec_bot",
    client_id: "exec_client",
    grant_epoch: 1,
    room_policy_revision: 1,
  };
  const reviewer = {
    owner_id: "coord_owner",
    project_id: "coord_proj",
    room_id: "rev_room",
    room_revision: 1,
    installation_id: "rev_inst",
    bot_id: "rev_bot",
    client_id: "rev_client",
    grant_epoch: 1,
    room_policy_revision: 1,
  };
  const terms = {
    version: "spawn.private-engineering-coordination.v1",
    task_ref: "task_1",
    engineering: { owner_id: "eng_owner", project_id: "eng_proj", room_id: "eng_room", room_revision: 1 },
    coordinator,
    executor,
    repository: "org/repo",
    commit: GIT,
    brief_sha256: `sha256:${HEX}`,
    delivery_ms: 60_000,
    expires_at_ms: 200_000,
    review_verification: { entry_point: "scripts/check.mjs", node_version: "v24.0.0" },
    review_automation: {
      version: "spawn.private-engineering-review-automation.v1",
      reviewer,
      candidate_name: "candidate.json",
      candidate_schema: ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA,
      verdict_name: "verdict.json",
      delivery_ms: 60_000,
      release_verdict: true,
    },
  };
  const rootId = hash(canonicalJson(terms));
  const manifest = {
    version: 1,
    provenance_kind: "external_executor",
    job_id: "assign_1",
    installation_id: executor.installation_id,
    grant_epoch: executor.grant_epoch,
    lease_generation: 1,
    artifacts: [
      {
        upload_id: "up_1",
        descriptor: {
          name: "candidate.json",
          media_type: "text/plain",
          sha256: HEX,
          size_bytes: 128,
        },
      },
    ],
  };
  const manifestHash = hash(canonicalJson(manifest)).slice(7);
  const original = { assignment_id: "assign_1", assignment_hash: HEX };
  const root = { id: rootId, state: "dispatched", terms, original };
  const source = {
    ...original,
    owner_id: executor.owner_id,
    project_id: executor.project_id,
    room_id: executor.room_id,
    installation_id: executor.installation_id,
    bot_id: executor.bot_id,
    grant_epoch: executor.grant_epoch,
    lease_generation: 1,
    state: "submitted",
    submission: { manifest_hash: manifestHash, manifest },
  };
  return { root, source, terms };
}

describe("private-engineering-automation hostile proxy and non-canonical input guards", () => {
  it("returns false from isReviewAutomation and throws ENGINEERING_REVIEW_AUTOMATION_TERMS for revoked proxies or non-canonical terms", () => {
    const { root, source, terms } = makeFixture();
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    expect(isReviewAutomation(revocable.proxy, terms)).toBe(false);
    expect(isReviewAutomation(terms.review_automation, revocable.proxy)).toBe(false);

    const nonCanonicalTerms = { ...terms, extra: Number.NaN };
    expect(() =>
      planAutomaticReview({
        root: { ...root, terms: nonCanonicalTerms },
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_TERMS");
  });

  it("normalizes non-canonical manifests and revoked proxies in selectedPin to ENGINEERING_REVIEW_AUTOMATION_FILE", () => {
    const { root, source } = makeFixture();
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    const nonCanonicalManifest = {
      ...source.submission.manifest,
      extra: Number.NaN,
    };
    expect(() =>
      planAutomaticReview({
        root,
        source: { ...source, submission: { ...source.submission, manifest: nonCanonicalManifest } },
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_FILE");

    expect(() =>
      planAutomaticReview({
        root,
        source: { ...source, submission: revocable.proxy },
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_FILE");
  });

  it("normalizes revoked proxy or throwing-getter selection to ENGINEERING_REVIEW_AUTOMATION_CONFLICT and hostile verifyAutomaticCandidate inputs to EVIDENCE", () => {
    const { root, source, terms } = makeFixture();
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: revocable.proxy,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_CONFLICT");

    const throwingSelection = Object.defineProperty({}, "state", {
      enumerable: true,
      get() {
        throw revocable.proxy;
      },
    });
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: throwingSelection,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_CONFLICT");

    const validText = JSON.stringify({
      schema: ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA,
      repository: terms.repository,
      base_commit: GIT,
      candidate_commit: GIT,
      candidate_tree: GIT,
      assignment_id: source.assignment_id,
      assignment_sha256: `sha256:${source.assignment_hash}`,
      entry_point: terms.review_verification.entry_point,
      node_version: terms.review_verification.node_version,
    });
    expect(() => verifyAutomaticCandidate(validText, revocable.proxy, source)).toThrow(
      "ENGINEERING_REVIEW_AUTOMATION_EVIDENCE",
    );
    expect(() => verifyAutomaticCandidate(validText, terms, revocable.proxy)).toThrow(
      "ENGINEERING_REVIEW_AUTOMATION_EVIDENCE",
    );
  });

  it("normalizes hostile root, terms getters, source, and reviewAssignment to TERMS/ORIGINAL", () => {
    const { root, source, terms } = makeFixture();
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    // Revoked proxy as root
    expect(() =>
      planAutomaticReview({
        root: revocable.proxy,
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_TERMS");

    // Throwing getters on root.terms, root.id, and terms.expires_at_ms
    const throwingTermsRoot = Object.defineProperty({}, "terms", {
      enumerable: true,
      get() {
        throw revocable.proxy;
      },
    });
    expect(() =>
      planAutomaticReview({
        root: throwingTermsRoot,
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_TERMS");

    const throwingIdRoot = Object.defineProperty({ ...root }, "id", {
      enumerable: true,
      get() {
        throw new TypeError("id boom");
      },
    });
    expect(() =>
      planAutomaticReview({
        root: throwingIdRoot,
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_TERMS");

    const throwingExpiryTerms = Object.defineProperty({ ...terms }, "expires_at_ms", {
      enumerable: true,
      get() {
        throw new TypeError("expiry boom");
      },
    });
    expect(() =>
      planAutomaticReview({
        root: { ...root, terms: throwingExpiryTerms },
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_TERMS");

    // Revoked proxy as source & throwing source.state
    expect(() =>
      planAutomaticReview({
        root,
        source: revocable.proxy,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_ORIGINAL");

    const throwingSourceState = Object.defineProperty({ ...source }, "state", {
      enumerable: true,
      get() {
        throw revocable.proxy;
      },
    });
    expect(() =>
      planAutomaticReview({
        root,
        source: throwingSourceState,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_ORIGINAL");

    // Build a valid reviewing selection to exercise reviewAssignment path
    const offerPlan = planAutomaticReview({
      root,
      source,
      selection: null,
      reviewAssignment: null,
      now: 100_000,
      hash,
      canonicalJson,
    });
    const reviewTerms = offerPlan.command.terms;
    const reviewSelection = {
      id: hash(canonicalJson(reviewTerms)),
      state: "reviewing",
      terms: reviewTerms,
      review: {
        assignment_id: "asgn-review-1",
        assignment_hash: "c".repeat(64),
      },
    };

    // Revoked proxy as reviewAssignment
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: reviewSelection,
        reviewAssignment: revocable.proxy,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_ORIGINAL");

    // Throwing reviewAssignment.state after matches() passes
    const validReviewerSeat = terms.review_automation.reviewer;
    const throwingReviewState = Object.defineProperty(
      {
        assignment_id: "asgn-review-1",
        assignment_hash: "c".repeat(64),
        owner_id: validReviewerSeat.owner_id,
        project_id: validReviewerSeat.project_id,
        installation_id: validReviewerSeat.installation_id,
        bot_id: validReviewerSeat.bot_id,
        grant_epoch: validReviewerSeat.grant_epoch,
        room_id: validReviewerSeat.room_id,
      },
      "state",
      {
        enumerable: true,
        get() {
          throw revocable.proxy;
        },
      },
    );
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: reviewSelection,
        reviewAssignment: throwingReviewState,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_ORIGINAL");
  });
});
