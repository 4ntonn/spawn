import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson, originalScope, verifyEnvelope, VERSION, type Envelope, type Digest } from "../src/core/research-exchange.mjs";
import { researchExperimentRecord } from "../../src/api/researchExperimentSchemas";
import { hashResearchAssignmentManifest, hashResearchPreregistration, validateResearchExperimentRecord, summarizeResearchExperiment } from "../src/core/research-experiment-record";

// Synthetic only: no official Lean verdict, grant, live lease, submission or funding.
const hash = (text: string): Digest => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const digest = (value: unknown) => hash(canonicalJson(value));
const statement = "∀ n : Nat, n = n";
const imports = ["Mathlib"];
const proof = "import Mathlib\ntheorem exampleProof : ∀ n : Nat, n = n := by intro n; rfl\n";
const policy = {
  image_sha256: hash("synthetic image"), checker_sha256: hash("synthetic checker"),
  toolchain: "synthetic-lean-v1", resource_policy: { wall_ms: 1200000, memory_bytes: 6979321856, cpus: 2, max_attempts: 1 },
};
const actor = (agent_ref: string, principal_ref: string, installation_ref: string) => ({agent_ref, principal_ref, installation_ref});
const author = actor("author", "owner-a", "install-a");
const critic = actor("critic", "owner-a", "install-a");
const independent = actor("external-critic", "owner-b", "install-b");
type ReviewPredicate = "distinct_agent" | "distinct_controlling_owner";
type Outcome = "accepted" | "rejected" | "timeout" | "resource_fault" | "cancelled" | "unknown";
function fixture(project = "project-a", predicate: ReviewPredicate = "distinct_agent") {
  const assignment = {
    project, repository: "fixture/proofs", base: "a".repeat(40), path: "Proof.lean",
    statement_sha256: hash(statement), imports_sha256: digest(imports),
    lease: { ref: "synthetic-lease", epoch: 1, expires_at_ms: 1000 },
    original_request: "one-proof", review_predicate: predicate,
    author, checker_policy_sha256: digest(policy),
  };
  const manifest = { assignment_sha256: digest(assignment), candidate_commit: "b".repeat(40), proof_sha256: hash(proof) };
  const candidate = {
    candidate_id: "candidate", revision: 1, parent_sha256: null,
    statement_sha256: assignment.statement_sha256, producer_ref: author.agent_ref,
    source: { kind: "git" as const, repo_ref: assignment.repository.replace("/", ":"), base: assignment.base,
      commit: manifest.candidate_commit, tree: "c".repeat(40),
      files: [{path: assignment.path, sha256: manifest.proof_sha256, size_bytes: Buffer.byteLength(proof)}] },
    checker_policy_sha256: assignment.checker_policy_sha256, supporting_evidence: [],
  };
  const candidate_sha256 = digest(candidate);
  const source = {room_ref: "proof-desk", project_ref: project};
  const target = {room_ref: "checker", project_ref: project};
  const payload = {kind: "verify" as const, candidate_sha256, checker_policy_sha256: assignment.checker_policy_sha256};
  const request: Envelope = {
    version: VERSION, assignment: {agenda_id: "pnp", question_id: "proof", assignment_id: "one-proof"},
    source, target, actor: author, message_id: "verify-2", thread_id: "proof-check",
    reply_to: "verify-1", sequence: 2, original_key: assignment.original_request,
    grant: {ref: "fixture-grant", epoch: 1}, expires_at_ms: assignment.lease.expires_at_ms,
    disclosure: {decision_ref: "fixture-decision", policy_sha256: digest(policy), purpose: "verification", recipient: target},
    payload, payload_sha256: digest(payload),
  };
  const assignmentPayload = {
    kind: "request" as const, purpose: "research" as const, question_sha256: digest(assignment),
    input: null, capability: null, parent_thread: null,
    budget: {mode: "external_self" as const, payer_ref: "fixture-payer", cap_micro_usd: null, authorization_ref: null},
  };
  const assignmentRequest: Envelope = {...request, message_id: "verify-1", original_key: "assignment-original",
    sequence: 1, reply_to: null, payload: assignmentPayload, payload_sha256: digest(assignmentPayload),
    disclosure: {...request.disclosure, purpose: "research"}};
  const review = {candidate_sha256, reviewer: predicate === "distinct_agent" ? critic : independent, predicate, verdict: "approve"};
  return {assignment, assignmentRequest, manifest, candidate, request, review, proof, statement, imports, policy};
}
type Fixture = ReturnType<typeof fixture>;
type Receipt = { original: string; request_sha256: Digest; assignment_sha256: Digest; manifest_sha256: Digest;
  candidate_sha256: Digest; checker_policy_sha256: Digest; review_sha256: Digest; outcome: Outcome; execution: "synthetic" };
function service(admitted: Fixture) {
  // Separate, out-of-band synthetic authority. No caller-selected lease or policy.
  const frozen = JSON.parse(canonicalJson(admitted)) as Fixture;
  const originals = new Map<string, Receipt>();
  let effects = 0;
  let active = true;
  let epoch = 1;
  async function run(input: Fixture, outcome: Outcome, now = 1) {
    const issued = await verifyEnvelope(input.assignmentRequest, hash);
    if (issued.envelope_sha256 !== digest(frozen.assignmentRequest)) throw Error("PNP_SCOPE_OR_ORIGINAL");
    const verified = await verifyEnvelope(input.request, hash);
    const key = originalScope(verified.envelope);
    if (digest(input.assignment) !== digest(frozen.assignment) || digest(input.manifest) !== digest(frozen.manifest) ||
        digest(input.candidate) !== digest(frozen.candidate) || verified.envelope_sha256 !== digest(frozen.request))
      throw Error("PNP_SCOPE_OR_ORIGINAL");
    if (hash(input.statement) !== frozen.assignment.statement_sha256 ||
        digest(input.imports) !== frozen.assignment.imports_sha256 || hash(input.proof) !== frozen.manifest.proof_sha256)
      throw Error("PNP_EXACT_BYTES");
    if (digest(input.policy) !== frozen.assignment.checker_policy_sha256) throw Error("PNP_CHECKER_POLICY");
    const reviewer = input.review.reviewer;
    if (input.review.candidate_sha256 !== digest(frozen.candidate) || input.review.predicate !== frozen.assignment.review_predicate ||
        input.review.verdict !== "approve" || digest(reviewer) !== digest(frozen.review.reviewer) || reviewer.agent_ref === frozen.assignment.author.agent_ref ||
        (input.review.predicate === "distinct_controlling_owner" && reviewer.principal_ref === frozen.assignment.author.principal_ref))
      throw Error("PNP_REVIEW");
    const old = originals.get(key);
    if (old) {
      if (old.review_sha256 !== digest(input.review)) throw Error("PNP_ORIGINAL_CONFLICT");
      return old; // historical result only, even after lease expiry/withdrawal
    }
    if (!active || epoch !== frozen.assignment.lease.epoch || now >= frozen.assignment.lease.expires_at_ms)
      throw Error("PNP_LEASE");
    // one effect only; real hosts must commit durably and resolve identities, not trust these references.
    effects++;
    const receipt: Receipt = {
      original: key, request_sha256: verified.envelope_sha256, assignment_sha256: digest(frozen.assignment),
      manifest_sha256: digest(frozen.manifest), candidate_sha256: digest(frozen.candidate),
      checker_policy_sha256: digest(frozen.policy), review_sha256: digest(input.review), outcome, execution: "synthetic",
    };
    originals.set(key, receipt);
    return receipt;
  }
  return {run, effects: () => effects, withdraw: () => { active = false; }, rotate: () => { epoch++; }};
}
function verification(receipt: Receipt) {
  return {kind: "verification" as const, candidate_sha256: receipt.candidate_sha256,
    checker_policy_sha256: receipt.checker_policy_sha256, receipt_sha256: digest(receipt),
    evidence_class: "synthetic" as const,
    verdict: receipt.outcome === "accepted" ? "pass" as const : receipt.outcome === "rejected" ? "fail" as const : "unknown" as const};
}
describe("PNP portable contribution profile (synthetic)", () => {
  it("binds exact candidate, reviewer and original verification envelope; same-owner critic is role separation", async () => {
    const f = fixture(), s = service(f), r = await s.run(f, "accepted");
    expect((await verifyEnvelope(f.assignmentRequest, hash)).envelope.payload).toMatchObject({kind: "request", question_sha256: digest(f.assignment)});
    const payload = verification(r);
    const result: Envelope = {...f.request, source: f.request.target, target: f.request.source,
      actor: actor("checker", "checker-owner", "checker-install"), sequence: 3, reply_to: f.request.message_id,
      message_id: "result-3", original_key: "result-original",
      disclosure: {...f.request.disclosure, recipient: f.request.source}, payload, payload_sha256: digest(payload)};
    expect((await verifyEnvelope(result, hash)).envelope.payload).toEqual(payload);
    expect(payload).toMatchObject({evidence_class: "synthetic", verdict: "pass"});
    expect(f.review.reviewer.principal_ref).toBe(author.principal_ref);
    s.withdraw();
    expect(await s.run(f, "unknown", 2000)).toEqual(r);
    expect(s.effects()).toBe(1);
  });
  it.each(["statement", "proof", "imports"] as const)("denies changed %s bytes", async field => {
    const f = fixture(), s = service(f);
    const input = structuredClone(f);
    if (field === "imports") input.imports.push("Other"); else input[field] += " ";
    await expect(s.run(input, "accepted")).rejects.toThrow("PNP_EXACT_BYTES");
    expect(s.effects()).toBe(0);
  });
  it("denies wrong resource/checker policy, changed candidate, and a second project", async () => {
    const f = fixture(), s = service(f);
    const wrong = structuredClone(f); wrong.policy.resource_policy.cpus = 4;
    await expect(s.run(wrong, "accepted")).rejects.toThrow("PNP_CHECKER_POLICY");
    const changed = structuredClone(f); changed.manifest.candidate_commit = "d".repeat(40); changed.candidate.source.commit = changed.manifest.candidate_commit;
    await expect(s.run(changed, "accepted")).rejects.toThrow("PNP_SCOPE_OR_ORIGINAL");
    await expect(s.run(fixture("project-b"), "accepted")).rejects.toThrow("PNP_SCOPE_OR_ORIGINAL");
    const other = fixture("project-b"), otherService = service(other);
    expect((await otherService.run(other, "accepted")).assignment_sha256).not.toBe(digest(f.assignment));
    expect(s.effects()).toBe(0);
  });
  it("denies stale, rotated and withdrawn leases before a fresh effect", async () => {
    const f = fixture();
    await expect(service(f).run(f, "accepted", 1000)).rejects.toThrow("PNP_LEASE");
    const s = service(f); s.rotate();
    await expect(s.run(f, "accepted")).rejects.toThrow("PNP_LEASE");
    const t = service(f); t.withdraw();
    await expect(t.run(f, "accepted")).rejects.toThrow("PNP_LEASE");
  });
  it("rejects self-review and same-owner review under a cross-owner predicate", async () => {
    const f = fixture(), s = service(f);
    const self = structuredClone(f); self.review.reviewer = author;
    await expect(s.run(self, "accepted")).rejects.toThrow("PNP_REVIEW");
    const stranger = structuredClone(f); stranger.review.reviewer = independent;
    await expect(s.run(stranger, "accepted")).rejects.toThrow("PNP_REVIEW");
    const external = fixture("project-a", "distinct_controlling_owner"), x = service(external);
    const same = structuredClone(external); same.review.reviewer = critic;
    await expect(x.run(same, "accepted")).rejects.toThrow("PNP_REVIEW");
    expect((await x.run(external, "accepted")).execution).toBe("synthetic");
  });
  it.each(["rejected", "timeout", "resource_fault", "cancelled", "unknown"] as const)("keeps %s original without a replacement effect", async outcome => {
    const f = fixture(), s = service(f), r = await s.run(f, outcome);
    expect(verification(r).verdict).toBe(outcome === "rejected" ? "fail" : "unknown");
    expect(await s.run(f, "accepted")).toEqual(r);
    expect(s.effects()).toBe(1);
  });
  it("retains every scheduled attempt and unknown observations in the existing experiment record", async () => {
    // Adapt the released synthetic missing-outcome record rather than inventing a ledger/schema.
    const record = researchExperimentRecord.parse(JSON.parse(readFileSync(
      new URL("./fixtures/research-experiment.missing.synthetic.v1.json", import.meta.url), "utf8")));
    const f = fixture(), receipt = await service(f).run(f, "unknown");
    const attempt = record.attempts.find(a => a.status === "unknown");
    if (!attempt) throw Error("fixture missing unknown attempt");
    attempt.evidence.push({ref: "pnp-original-unknown", sha256: digest(receipt), version: "synthetic-v1"});
    record.preregistration.assignment_manifest_sha256 = hashResearchAssignmentManifest(record);
    record.preregistration_sha256 = hashResearchPreregistration(record.preregistration);
    expect(validateResearchExperimentRecord(record)).toEqual(record);
    const summary = summarizeResearchExperiment(record);
    expect(summary.evidence_mode).toBe("synthetic");
    expect(summary.authority).toBe("descriptive_only");
    expect(summary.attempt_statuses.unknown).toBe(1);
    expect(summary.full_actual_external_micro_usd).toBeNull();
    expect(attempt.measurements.every(m => m.observation.status !== "observed")).toBe(true);
  });
});
