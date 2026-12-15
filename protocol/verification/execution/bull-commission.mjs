import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalJson, verifyRetainedEnvelope } from '../../spawn-backend/src/core/research-exchange.mjs';
import { prepare, PROFILE, RULE, policyDigest } from './handoff.mjs';
import { OPENVM_PROFILE, verifyDeliveryBytes } from './verify.mjs';
import { replayDeliveryBytes } from './evaluate.mjs';
// Match Core's hash on strict canonical JSON wire values; no example dependency.

const prefix = 'spawn.bull-proof-criterion.v1:';
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const hash = value => digest(typeof value === 'string' ? value : canonicalJson(value));
const snapshot = value => JSON.parse(canonicalJson(value));
const check = (ok, code) => { if (!ok) throw Error(code); };
const isRecord = value => {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
};
const ownData = (record, key) => {
  try {
    if (!isRecord(record)) return { ok: false };
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || !desc.enumerable || !('value' in desc)) return { ok: false };
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false };
  }
};
const safeSnapshot = (value, code) => {
  try {
    return snapshot(value);
  } catch {
    throw Error(code);
  }
};
const snapshotWork = (work, keys) => {
  check(isRecord(work), 'BULL_PROOF_ORIGINAL_MISMATCH');
  const out = Object.create(null);
  for (const key of keys) {
    const field = ownData(work, key);
    check(field.ok, 'BULL_PROOF_ORIGINAL_MISMATCH');
    out[key] = field.value;
  }
  return out;
};
const validId = value => typeof value === 'string' && idPattern.test(value);
const validDigest = value => typeof value === 'string' && digestPattern.test(value);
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
export function proofPolicy(profile) {
  check([PROFILE, OPENVM_PROFILE].includes(profile), 'BULL_PROOF_PROFILE_UNSUPPORTED');
  const path = profile === PROFILE ? 'profile.json' : 'openvm/profile.json';
  const policy = JSON.parse(readFileSync(new URL('./' + path, import.meta.url), 'utf8'));
  check(policy.profile === profile, 'BULL_PROOF_PROFILE_UNSUPPORTED');
  return policy;
}

// The existing bilateral proposal commits its criteria array; the peer digest
// already commits the selected input, stage, buyer and provider. No new signed
// fields or generic payment/approval authority are introduced by this example.
export function proofCriterion(request, profile) {
  const policy = proofPolicy(profile);
  const peer = safeSnapshot(request, 'BULL_PROOF_INPUT_UNSUPPORTED');
  check(isRecord(peer), 'BULL_PROOF_INPUT_UNSUPPORTED');
  // A selected_input_policy commits the exact input size (byte_length is
  // the selected input's length, valid up to 16 MiB in the peer schema),
  // while the proof path caps input at 4096 bytes. Minting a pin for a
  // larger input would commit criteria no prepare/replay/verify call can
  // ever accept, and the buyer would only learn that after funding.
  const inputPolicy = peer.selected_input_policy;
  check(validId(peer.stage_id) && Number.isSafeInteger(peer.stage_revision) &&
    peer.stage_revision > 0 && peer.selected_input?.classification === 'public' &&
    validDigest(peer.selected_input.content_hash) &&
    Number.isSafeInteger(peer.selected_input.revision) && peer.selected_input.revision > 0 &&
    !peer.selected_output_policy &&
    (!inputPolicy || (Number.isSafeInteger(inputPolicy.byte_length) &&
      inputPolicy.byte_length >= 1 && inputPolicy.byte_length <= 4096)),
    'BULL_PROOF_INPUT_UNSUPPORTED');
  return prefix + canonicalJson({
    schema: 'spawn.bull-proof-criterion.v1', profile, rule: RULE,
    checker_policy_sha256: policyDigest, profile_policy_sha256: hash(policy), output_schema: 'uint32le',
    peer_request_digest: hash(peer), stage: peer.stage_id, stage_revision: peer.stage_revision,
    input_sha256: peer.selected_input.content_hash, input_revision: peer.selected_input.revision,
  });
}

// Only retained host-authoritative original journal records and peer requests
// are inputs here. A provider-supplied order, alias or envelope is not authority.
function bindingFor(order, peer, criteria, receiverProfile) {
  check(isRecord(order) && isRecord(peer), 'BULL_PROOF_ORIGINAL_MISMATCH');
  const terms = order.terms, selected = order.delivery;
  check(terms?.schema === 'spawn.bull-funded-order.v1' && terms.provider === 'bull' &&
    order.order_digest === hash(terms) && terms.peer_request_digest === hash(peer) &&
    terms.buyer_installation === peer.buyer?.installation_id &&
    terms.seller_installation === peer.provider?.installation_id &&
    terms.service_revision === peer.service_revision &&
    validId(terms.order_id) && order.job_id === terms.order_id &&
    selected && Number.isSafeInteger(selected.revision) && selected.revision > 0 &&
    validDigest(selected.artifact_hash) && validId(selected.receipt_id),
    'BULL_PROOF_ORIGINAL_MISMATCH');
  const { buyer, seller } = order.approvals ?? {};
  check(buyer?.role === 'buyer' && seller?.role === 'seller' &&
    buyer.order_digest === order.order_digest && seller.order_digest === order.order_digest &&
    buyer.installation_id === terms.buyer_installation && seller.installation_id === terms.seller_installation &&
    validId(buyer.owner_id) && validId(seller.owner_id) && buyer.owner_id !== seller.owner_id,
    'BULL_PROOF_APPROVAL_MISMATCH');
  check(Array.isArray(criteria) && criteria.length > 0 && criteria.length <= 16 &&
    criteria.every(x => typeof x === 'string' && x.length > 0 && x.length <= 4096) &&
    hash(criteria) === terms.criteria_digest, 'BULL_PROOF_CRITERIA_MISMATCH');
  const pins = criteria.filter(x => x.startsWith(prefix));
  check(pins.length === 1 && pins[0] === proofCriterion(peer, receiverProfile),
    'BULL_PROOF_POLICY_MISMATCH');
  return {
    schema: 'spawn.bull-proof-delivery.v1', order_id: terms.order_id,
    order_digest: order.order_digest, peer_request_digest: terms.peer_request_digest,
    criteria_digest: terms.criteria_digest, profile: receiverProfile, rule: RULE,
    profile_policy_sha256: hash(proofPolicy(receiverProfile)),
    stage: peer.stage_id, stage_revision: peer.stage_revision,
    input_sha256: peer.selected_input.content_hash, input_revision: peer.selected_input.revision,
    artifact_sha256: selected.artifact_hash, artifact_revision: selected.revision,
    delivery_receipt_id: selected.receipt_id,
  };
}

// A provider can prepare a candidate statement only after the exact delivery
// is selected. The buyer independently reconstructs this commitment.
export function bullProofStatement(work) {
  const fields = snapshotWork(work, ['order', 'request', 'criteria', 'receiverProfile']);
  return hash(bindingFor(
    safeSnapshot(fields.order, 'BULL_PROOF_ORIGINAL_MISMATCH'),
    safeSnapshot(fields.request, 'BULL_PROOF_ORIGINAL_MISMATCH'),
    safeSnapshot(fields.criteria, 'BULL_PROOF_CRITERIA_MISMATCH'),
    fields.receiverProfile,
  ));
}

async function inspect(work) {
  // Snapshot all selected records and bytes before the first asynchronous read.
  const fields = snapshotWork(work, ['order', 'request', 'criteria', 'receiverProfile', 'delivery', 'input', 'artifact']);
  const original = safeSnapshot(fields.order, 'BULL_PROOF_ORIGINAL_MISMATCH');
  const peer = safeSnapshot(fields.request, 'BULL_PROOF_ORIGINAL_MISMATCH');
  const criteria = safeSnapshot(fields.criteria, 'BULL_PROOF_CRITERIA_MISMATCH');
  const binding = bindingFor(original, peer, criteria, fields.receiverProfile);
  const selectedInput = snapshotBytes(fields.input, 0, 4096, 'BULL_PROOF_BYTE_LIMIT');
  const selectedArtifact = snapshotBytes(fields.artifact, 4, 4, 'BULL_PROOF_BYTE_LIMIT');
  check(digest(selectedInput) === binding.input_sha256 &&
    digest(selectedArtifact) === binding.artifact_sha256, 'BULL_PROOF_BYTES_CHANGED');
  const delivery = safeSnapshot(fields.delivery, 'BULL_PROOF_ENVELOPE_MISMATCH');
  const { envelope, envelope_sha256 } = await verifyRetainedEnvelope(delivery, hash);
  const candidate = envelope?.payload?.candidate;
  // This public example uses exact synthetic endpoint aliases. A real host must
  // resolve its own authenticated, privacy-scoped research alias mapping first.
  check(['candidate', 'correction'].includes(envelope?.payload?.kind) &&
    envelope?.assignment?.assignment_id === binding.order_id &&
    envelope?.source?.project_ref === peer.provider.project_id && envelope?.source?.room_ref === peer.provider.room_id &&
    envelope?.target?.project_ref === peer.buyer.project_id && envelope?.target?.room_ref === peer.buyer.room_id &&
    envelope?.actor?.principal_ref === original.approvals.seller.owner_id &&
    envelope?.actor?.installation_ref === peer.provider.installation_id &&
    candidate?.statement_sha256 === hash(binding) &&
    candidate.revision === binding.artifact_revision &&
    candidate.checker_policy_sha256 === policyDigest &&
    candidate.source?.kind === 'file' && candidate.source?.sha256 === binding.artifact_sha256 &&
    candidate.source?.size_bytes === 4, 'BULL_PROOF_ENVELOPE_MISMATCH');
  return { binding, envelope_sha256,
    args: { delivery: envelope, stage: binding.stage, input: selectedInput, artifact: selectedArtifact } };
}

// Preparation and replay are not independent proof, acceptance or settlement.
export async function prepareBullProof(work) {
  const { binding, args, envelope_sha256 } = await inspect(work);
  const prepared = await prepare(args.delivery, args.stage, args.input, args.artifact);
  return { binding, envelope_sha256, guestInput: prepared.guestInput, expectedJournal: prepared.expectedJournal };
}
export async function replayBullProof(work) {
  const { binding, args, envelope_sha256 } = await inspect(work);
  const replay = await replayDeliveryBytes(RULE, args);
  check(replay.envelope_sha256 === envelope_sha256 && replay.stage === binding.stage &&
    replay.input_sha256 === binding.input_sha256 && replay.artifact_sha256 === binding.artifact_sha256 &&
    replay.verdict === 'direct_replay_matched', 'BULL_PROOF_VERDICT_MISMATCH');
  return { ...binding, envelope_sha256, verdict: 'direct_replay_matched' };
}

// Only the receiving host selects the local verifier path and profile. The
// existing Core native adapter checks the pinned binary and exact guest journal.
export async function verifyBullProof(work, receipt, localVerifier) {
  check(typeof localVerifier === 'string' && localVerifier.length > 0, 'BULL_PROOF_RECEIPT_REQUIRED');
  const proof = snapshotBytes(receipt, 1, 8 * 1024 * 1024, 'BULL_PROOF_RECEIPT_REQUIRED');
  const { binding, args, envelope_sha256 } = await inspect(work);
  const policy = proofPolicy(binding.profile);
  check(hash(policy) === binding.profile_policy_sha256, 'BULL_PROOF_POLICY_MISMATCH');
  const verified = await verifyDeliveryBytes(binding.profile, { ...args, receipt: proof, localVerifier });
  check(hash(proofPolicy(binding.profile)) === binding.profile_policy_sha256 &&
    (binding.profile === PROFILE ? verified.image_id === policy.image_id : verified.exe_commit === policy.exeCommit) &&
    verified.verdict === 'execution_verified' && verified.envelope_sha256 === envelope_sha256 &&
    verified.profile === binding.profile && verified.stage === binding.stage &&
    verified.rule === binding.rule && verified.receipt_sha256 === digest(proof), 'BULL_PROOF_VERDICT_MISMATCH');
  return { ...binding, envelope_sha256, receipt_sha256: verified.receipt_sha256, verdict: 'execution_verified' };
}
