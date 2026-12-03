import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { canonicalJson } from "../src/core/research-exchange.mjs";
// @ts-expect-error -- untyped ESM module
import { ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA, planAutomaticReview, verifyAutomaticCandidate } from "../src/core/private-engineering-automation.mjs";

const hash = (text: string) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const HEX = "a".repeat(64);
const GIT = "b".repeat(40);

function fixture(opts: { sparseArtifacts?: boolean; expiresAtMs?: unknown } = {}) {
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
    expires_at_ms: opts.expiresAtMs ?? 200_000,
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
  const artifact = {
    upload_id: "up_1",
    descriptor: {
      name: "candidate.json",
      media_type: "text/plain",
      sha256: HEX,
      size_bytes: 128,
    },
  };
  const artifacts = opts.sparseArtifacts ? Object.assign(new Array(2), { 0: artifact }) : [artifact];
  const manifest = {
    version: 1,
    provenance_kind: "external_executor",
    job_id: "assign_1",
    installation_id: executor.installation_id,
    grant_epoch: executor.grant_epoch,
    lease_generation: 1,
    artifacts,
  };
  const manifestHash = hash(
    opts.sparseArtifacts ? JSON.stringify(manifest) : canonicalJson(manifest),
  ).slice(7);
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

test("planAutomaticReview rejects non-integer or NaN now instead of bypassing expiry checks", () => {
  const { root, source } = fixture();
  for (const badNow of [NaN, undefined, -1, 1.5, Infinity]) {
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: null,
        reviewAssignment: null,
        now: badNow,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_CLOCK");
  }
});

test("planAutomaticReview rejects sparse manifest artifact arrays with holes", () => {
  const { root, source } = fixture({ sparseArtifacts: true });
  const jsonCanon = (v: unknown) => JSON.stringify(v);
  root.id = hash(jsonCanon(root.terms));
  expect(() =>
    planAutomaticReview({
      root,
      source,
      selection: null,
      reviewAssignment: null,
      now: 100_000,
      hash,
      canonicalJson: jsonCanon,
    }),
  ).toThrow("ENGINEERING_REVIEW_AUTOMATION_FILE");
});

test("verifyAutomaticCandidate throws ENGINEERING_REVIEW_AUTOMATION_EVIDENCE on malformed terms or source", () => {
  const payload = JSON.stringify({
    schema: ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA,
    repository: "org/repo",
    base_commit: GIT,
    candidate_commit: GIT,
    candidate_tree: GIT,
    assignment_id: "assign_1",
    assignment_sha256: `sha256:${HEX}`,
    entry_point: "scripts/check.mjs",
    node_version: "v24.0.0",
  });
  expect(() => verifyAutomaticCandidate(payload, null, null)).toThrow(
    "ENGINEERING_REVIEW_AUTOMATION_EVIDENCE",
  );
  expect(() => verifyAutomaticCandidate(123, {}, {})).toThrow(
    "ENGINEERING_REVIEW_AUTOMATION_EVIDENCE",
  );
});

test("planAutomaticReview rejects non-object selection or malformed selection.terms with ENGINEERING_REVIEW_AUTOMATION_CONFLICT", () => {
  const { root, source } = fixture();
  const offer = planAutomaticReview({
    root,
    source,
    selection: null,
    reviewAssignment: null,
    now: 100_000,
    hash,
    canonicalJson,
  });
  expect(offer.state).toBe("action");
  const reviewId = hash(canonicalJson((offer as { command: { terms: unknown } }).command.terms));

  for (const badSelection of [
    "corrupt-selection",
    [],
    { id: reviewId, state: "offered", terms: undefined },
    { id: reviewId, state: "offered", terms: { invalid: Number.NaN } },
  ]) {
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: badSelection,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_CONFLICT");
  }
});

test("planAutomaticReview rejects a selection with the expected ID but a different reviewer", () => {
  const { root, source } = fixture();
  const input = { root, source, reviewAssignment: null, now: 100_000, hash, canonicalJson };
  const offer = planAutomaticReview({ ...input, selection: null });
  expect(offer.command.action).toBe("offer_review");
  const terms = offer.command.terms;
  const selection = { id: hash(canonicalJson(terms)), state: "offered", terms };
  expect(planAutomaticReview({ ...input, selection }).command.action).toBe("accept_review");
  const otherTerms = { ...terms, reviewer: { ...terms.reviewer, installation_id: "other_review_installation" } };
  expect(() => planAutomaticReview({ ...input, selection: { ...selection, terms: otherTerms } }))
    .toThrow("ENGINEERING_REVIEW_AUTOMATION_CONFLICT");
});
