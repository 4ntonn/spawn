import { createHash } from 'node:crypto';
import { canonicalJson } from '../../spawn-backend/src/core/research-exchange.mjs';
import { ResearchStageEvidence } from './stage-evidence.mjs';
import { prepareBullProof, proofPolicy } from './bull-commission.mjs';
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const H = value => digest(canonicalJson(value));
const snapshot = value => JSON.parse(canonicalJson(value));
const check = (ok, code) => { if (!ok) throw Error(code); };
const ref = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const hashRef = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get;
const typedArraySet = typedArrayPrototype.set;
const snapshotBytes = (value, min, max, code) => {
  let out;
  try {
    if (typedArrayTag.call(value) !== 'Uint8Array') throw TypeError();
    const length = typedArrayLength.call(value);
    if (length < min || length > max) throw RangeError();
    out = Buffer.allocUnsafe(length);
    typedArraySet.call(out, value);
  } catch {
    throw Error(code);
  }
  return out;
};

// Node workbench host only. resolveReview must synchronously resolve the
// authenticated independent arbiter's current approval of the exact original,
// retained peer/criteria/bytes and permitted research delivery. A browser
// payload, provider verdict or digest is never an implementation of this port.
// Existing financial and ordinary review admission stay with the host.
export class BullProofReviews {
  constructor(workspace, journal, evidence, resolveReview) {
    check(evidence instanceof ResearchStageEvidence && evidence.store === workspace.store &&
      typeof resolveReview === 'function', 'BULL_PROOF_HOST_REQUIRED');
    journal.assertSqlAuthority(workspace.store.sql);
    this.store = workspace.store;
    this.journal = journal;
    this.evidence = evidence;
    this.resolveReview = resolveReview;
    this.store.sql.exec(`CREATE TABLE IF NOT EXISTS bull_proof_review_binding_v1 (
      order_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
      record_sha256 TEXT NOT NULL, PRIMARY KEY(order_id,revision))`);
  }

  #capture(subject, orderId) {
    return this.store.atomic(() => {
      const order = this.journal.read(orderId);
      check(order?.terms.order_id === orderId && order.order_digest === H(order.terms) &&
        order.delivery && ['delivered','reviewed'].includes(order.status),
        'BULL_PROOF_ORIGINAL_MISMATCH');
      const host = this.resolveReview(subject, snapshot(order));
      check(host && ref(host.authority_fence) && hashRef(host.delivery_id) &&
        host.review?.decision === 'accept' && host.review.order_digest === order.order_digest &&
        host.review.arbiter === order.terms.arbiter &&
        host.review.owner_id !== order.approvals.buyer.owner_id &&
        host.review.owner_id !== order.approvals.seller.owner_id &&
        H(host.review.delivery) === H(order.delivery) &&
        (!order.review || H(host.review) === H(order.review)),
        'BULL_PROOF_REVIEW_AUTHORITY_REQUIRED');
      const input = snapshotBytes(host.input, 0, 4096, 'BULL_PROOF_BYTE_LIMIT');
      const artifact = snapshotBytes(host.artifact, 4, 4, 'BULL_PROOF_BYTE_LIMIT');
      const request = snapshot(host.request), criteria = snapshot(host.criteria), review = snapshot(host.review);
      const stage = request.stage_id;
      // Read the receiver's authorized retained envelope, not supplied proof JSON.
      const delivery = this.evidence.queue.transport.read(host.delivery_id, subject);
      const retained = this.evidence.read(subject, host.delivery_id, stage);
      check(retained, 'BULL_PROOF_RETAINED_RECEIPT_REQUIRED');
      const fence = this.evidence.historicalFence(subject, host.delivery_id, stage);
      check(fence.requirement === 'independent_receipt' &&
        fence.record_sha256 === H(retained.record) &&
        fence.input_sha256 === digest(input) && fence.artifact_sha256 === digest(artifact) &&
        fence.profile === host.receiverProfile && fence.receipt_sha256 === digest(retained.proof),
        'BULL_PROOF_SELECTION_CHANGED');
      const policy = H(proofPolicy(host.receiverProfile));
      const identity = H({
        order, request, criteria, review, delivery, delivery_id: host.delivery_id,
        profile: host.receiverProfile, policy, authority_fence: host.authority_fence,
        input_sha256: digest(input), artifact_sha256: digest(artifact), proof_fence: fence,
      });
      return {
        identity, order: snapshot(order), review, policy, fence: snapshot(fence), stage,
        deliveryId: host.delivery_id, retained: snapshot(retained.record),
        work: { order: snapshot(order), request, criteria, receiverProfile: host.receiverProfile,
          delivery: snapshot(delivery), input, artifact },
      };
    });
  }

  async accept(subject, orderId) {
    check(ref(orderId), 'BULL_PROOF_ORIGINAL_MISMATCH');
    const before = this.#capture(subject, orderId);
    const prepared = await prepareBullProof(before.work);
    const binding = prepared.binding;
    check(binding.profile_policy_sha256 === before.policy &&
      before.retained.assignment?.assignment_id === orderId &&
      before.retained.stage === binding.stage &&
      before.retained.envelope_sha256 === prepared.envelope_sha256 &&
      before.retained.input_sha256 === binding.input_sha256 &&
      before.retained.artifact_sha256 === binding.artifact_sha256 &&
      before.retained.verification?.verdict === 'execution_verified' &&
      before.retained.verification.profile === binding.profile &&
      before.retained.verification.rule === binding.rule &&
      before.retained.verification.receipt_sha256 === before.fence.receipt_sha256,
      'BULL_PROOF_VERDICT_MISMATCH');
    // Actually re-run the existing pinned Core verifier. A retained digest or
    // direct replay alone cannot authorize this positive review.
    const verified = await this.evidence.reverify(subject, before.deliveryId, before.stage);
    check(H(verified) === before.fence.record_sha256, 'BULL_PROOF_VERDICT_MISMATCH');
    const policy = proofPolicy(binding.profile);
    check(H(policy) === before.policy &&
      (policy.image_id ? verified.verification.image_id === policy.image_id :
        verified.verification.exe_commit === policy.exeCommit),
      'BULL_PROOF_POLICY_MISMATCH');
    return this.store.atomic(() => {
      const latest = this.#capture(subject, orderId);
      check(latest.identity === before.identity, 'BULL_PROOF_SELECTION_CHANGED');
      const record = {
        schema: 'spawn.bull-proof-review-binding.v1', order_id: orderId,
        order_digest: binding.order_digest, peer_request_digest: binding.peer_request_digest,
        criteria_digest: binding.criteria_digest, stage: binding.stage,
        stage_revision: binding.stage_revision, profile: binding.profile,
        profile_policy_sha256: binding.profile_policy_sha256,
        input_sha256: binding.input_sha256, artifact_sha256: binding.artifact_sha256,
        artifact_revision: binding.artifact_revision, delivery_receipt_id: binding.delivery_receipt_id,
        review_receipt_id: latest.review.receipt_id, review_sha256: H(latest.review),
        research_delivery_id: latest.deliveryId, evidence_record_sha256: latest.fence.record_sha256,
        receipt_sha256: latest.fence.receipt_sha256,
      };
      const encoded = canonicalJson(record);
      const prior = Array.from(this.store.sql.exec(
        'SELECT body,record_sha256 FROM bull_proof_review_binding_v1 WHERE order_id=? AND revision=?',
        orderId, binding.artifact_revision,
      ))[0];
      if (prior) check(prior.body === encoded && prior.record_sha256 === digest(encoded),
        'BULL_PROOF_REVIEW_CONFLICT');
      // A pre-existing ordinary review cannot be retroactively declared proof-qualified.
      else check(!latest.order.review, 'BULL_PROOF_REVIEW_CONFLICT');
      const reviewed = this.journal.recordReview(orderId, latest.review);
      if (!prior) this.store.sql.exec(
        'INSERT INTO bull_proof_review_binding_v1 VALUES(?,?,?,?)',
        orderId, binding.artifact_revision, encoded, digest(encoded));
      return { review: reviewed.review, proof_binding: record };
    });
  }
}
