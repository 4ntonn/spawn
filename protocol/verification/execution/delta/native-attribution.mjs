// Receiver-local bridge to the Delta v2 mission/checkout ports qualified in #473.
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../../spawn-backend/src/core/research-exchange.mjs';
import { DELTA_RISC_ZERO_PROFILE, DELTA_OPENVM_PROFILE } from '../verify.mjs';
import { STAGE } from './verify.mjs';

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const digest = value => sha(canonicalJson(value));
const eq = (a, b) => canonicalJson(a) === canonicalJson(b);
const hash = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
const ref = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value);
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get;
const typedArraySet = typedArrayPrototype.set;
function requireValue(condition, reason) {
  if (!condition) throw Error('Delta W6 attribution: ' + reason);
}

async function nativeOriginal(port, subject, request) {
  requireValue(request.version === 'spawn.slop-cash.mission-v2' && request.stage === 'formalization', 'expected native formalization request');
  await port.assertCurrent(subject, request, 'read');
  const plan = await port.readPlan(subject, request.mission_id);
  const { cancelled, baseline_complete, ...immutable } = plan;
  requireValue(cancelled === false && baseline_complete === true && request.plan_sha256 === port.hash(immutable), 'mission unavailable or changed');
  for (const field of ['mission_id','mission_revision','work_id','work_revision','owner_id','project_id',
    'room_id','room_revision','mandate_sha256','baseline_sha256','mission_sha256','work_sha256','source_binding_sha256','target_sha256','knowledge_release_sha256']) {
    requireValue(request[field] === plan[field], 'mission binding changed');
  }
  const key = { version: request.version, owner_id: plan.owner_id, project_id: plan.project_id, mission_id: plan.mission_id,
    mission_revision: plan.mission_revision, work_id: plan.work_id, work_revision: plan.work_revision, stage: request.stage };
  // Keep our own copy: a host may hand back one mutable object on every read,
  // and #verify compares this first read with a later one.
  const original = structuredClone(await port.readOriginal(subject, request));
  requireValue(original?.state === 'selected' && original.original_key === request.original_key &&
    request.original_key === 'delta-v2-' + port.hash(key).slice(7) && original.request_sha256 === port.hash(request) &&
    ref(original.native_id), 'native formalization original unavailable');
  const s = original.selection;
  requireValue(s?.outcome === 'result' && s.candidate && hash(s.release_sha256) && hash(s.artifact_sha256) &&
    hash(s.native_receipt_sha256) && eq(request.actor, plan.actors.formalization) &&
    s.controlling_principal === request.actor.controlling_principal && s.installation_id === request.actor.installation_id &&
    s.grant_epoch === request.actor.grant_epoch, 'invalid selected formalization');
  const nativeSelectionDigest = port.hash(s);
  const nativeCandidateDigest = port.hash(s.candidate);
  requireValue(hash(nativeSelectionDigest) && hash(nativeCandidateDigest), 'invalid native digests');
  return { plan, original, selection: s, nativeSelectionDigest, nativeCandidateDigest };
}

function approved(policy, request, original, nativeSelectionDigest) {
  requireValue(policy && ref(policy.fence) && ref(policy.native_fence) && ref(policy.checkout_fence) && ref(policy.delivery_id) && hash(policy.stage_record_sha256) &&
    policy.native_original_key === request.original_key && policy.native_request_sha256 === original.request_sha256 &&
    policy.native_selection_sha256 === nativeSelectionDigest && policy.native_release_sha256 === original.selection.release_sha256 &&
    policy.source_receipt_sha256 === original.selection.candidate.source_receipt_sha256 &&
    typeof policy.path === 'string' && /^ArkLib\/Research\/ProximityGap\/(?:[A-Za-z0-9_]+\/)*[A-Za-z0-9_]+\.lean$/.test(policy.path),
  'link authority denied');
  return structuredClone(policy);
}

// The native source verifier proved the selected change's full SHA-256. The host may
// supply those bytes from its content cache, including after the Git input goes offline.
export function extractCertificate(bytes, change) {
  let snapshot;
  let expectedAfterSha256;
  try {
    if (change === null || typeof change !== 'object' || Array.isArray(change)) throw TypeError();
    const bytesDesc = Object.getOwnPropertyDescriptor(change, 'bytes');
    const afterDesc = Object.getOwnPropertyDescriptor(change, 'after_sha256');
    if (!bytesDesc?.enumerable || !('value' in bytesDesc) || !afterDesc?.enumerable || !('value' in afterDesc)) {
      throw TypeError();
    }
    const expectedBytes = bytesDesc.value;
    expectedAfterSha256 = afterDesc.value;
    if (typedArrayTag.call(bytes) !== 'Uint8Array') throw TypeError();
    const length = typedArrayLength.call(bytes);
    if (!Number.isSafeInteger(expectedBytes) || length !== expectedBytes || length > 2 * 1024 * 1024 || !hash(expectedAfterSha256)) {
      throw RangeError();
    }
    snapshot = Buffer.allocUnsafe(length);
    typedArraySet.call(snapshot, bytes);
  } catch {
    throw Error('Delta W6 attribution: changed Lean source bytes mismatch');
  }
  requireValue(sha(snapshot) === expectedAfterSha256, 'changed Lean source bytes mismatch');
  const prefix = '-- spawn.delta-w6-certificate.v1 ';
  // The selected change may carry CRLF line endings (its hash above is over
  // those exact bytes); the carriage return is line ending, not part of the
  // hex annotation, so split on either spelling.
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(snapshot).split(/\r?\n/).filter(line => line.startsWith(prefix));
  requireValue(lines.length === 1, 'expected one certificate annotation');
  const encoded = lines[0].slice(prefix.length);
  requireValue(/^(?:[0-9a-f]{2}){1,105}$/.test(encoded), 'invalid certificate annotation');
  return Buffer.from(encoded, 'hex');
}

export class NativeDeltaW6Attribution {
  // resolveLink is an installed synchronous authorization fence in the receiver's
  // transaction. Its native_fence covers mission/selection read authority; checkout_fence
  // covers current custody/read authority over the recovered source. resolveCheckout returns a receiver-resolved native selection,
  // retained receipt, checkout root, selected file bytes and checkout read grant.
  constructor({ stageEvidence, missionPort, recoverCandidateCheckout, resolveCheckout, resolveLink }) {
    this.stage = stageEvidence;
    this.store = stageEvidence.store;
    this.port = missionPort;
    this.recover = recoverCandidateCheckout;
    this.resolveCheckout = resolveCheckout;
    this.resolveLink = resolveLink;
    this.store.sql.exec(`CREATE TABLE IF NOT EXISTS research_delta_w6_attribution_v1 (
      original TEXT PRIMARY KEY, record TEXT NOT NULL, record_sha256 TEXT NOT NULL)`);
  }

  attach(subject, retainedFormalizationRequest) { return this.#verify('attach', subject, retainedFormalizationRequest); }
  reverify(subject, retainedFormalizationRequest) { return this.#verify('reverify', subject, retainedFormalizationRequest); }

  async #verify(action, subject, retainedRequest) {
    const request = structuredClone(retainedRequest);
    const { plan, original, selection: s, nativeSelectionDigest, nativeCandidateDigest } = await nativeOriginal(this.port, subject, request);
    // The caller provides an identifier/request for lookup only. The installed
    // port supplies the selected Git candidate and the authorized release.
    const key = request.original_key;
    const policy = () => approved(this.resolveLink(action, subject, structuredClone(request), structuredClone(original)), request, original, nativeSelectionDigest);
    const { link, stageFence } = this.store.atomic(() => {
      const link = policy();
      return { link, stageFence: this.stage.historicalFence(subject, link.delivery_id, STAGE) };
    });
    const local = await this.resolveCheckout(subject, structuredClone(link));
    const selection = structuredClone(local.selection);
    const expectedReceipt = structuredClone(local.expectedReceipt);
    requireValue(selection.mission_sha256 === plan.mission_sha256 && selection.target_sha256 === plan.target_sha256 &&
      selection.source_binding_sha256 === plan.source_binding_sha256 && selection.checker_policy_sha256 === plan.checker.policy_sha256 &&
      selection.statement_sha256 === plan.checker.statement_sha256 && selection.imports_sha256 === plan.checker.imports_sha256 &&
      selection.axiom_policy_sha256 === plan.checker.axiom_policy_sha256 && selection.claim_strength === plan.checker.claim_strength &&
      selection.repository === plan.checker.repository && selection.repository_id === plan.checker.repository_id &&
      selection.base?.commit === plan.checker.base && expectedReceipt.source_receipt_sha256 === link.source_receipt_sha256,
    'wrong native candidate selection');
    const change = selection.changes.find(item => item.path === link.path);
    requireValue(change, 'source path is not a selected change');
    const input = extractCertificate(local.fileBytes, change);
    const recovered = await this.recover({ selection, expectedReceipt, checkoutRoot: local.checkoutRoot,
      authorize: local.authorize, signal: local.signal });
    requireValue(eq(recovered.candidate, s.candidate) && eq(recovered.receipt, expectedReceipt), 'recovered Git candidate mismatch');
    const evidence = await this.stage.reverify(subject, link.delivery_id, STAGE);
    const proof = evidence.verification;
    requireValue(digest(evidence) === link.stage_record_sha256 && [DELTA_RISC_ZERO_PROFILE,DELTA_OPENVM_PROFILE].includes(proof.profile) &&
      proof.rule === 'spawn.check.delta-w6-collinear.v1' && ['pass','reject'].includes(proof.check_outcome) &&
      evidence.input_sha256 === sha(input) && proof.input_sha256 === evidence.input_sha256, 'W6 evidence does not match selected certificate');
    const record = { version: 'spawn.delta.w6-native-attribution.v1', native_original_key: key, native_id: original.native_id,
      mission_id: plan.mission_id, mission_revision: plan.mission_revision, mission_sha256: plan.mission_sha256,
      work_id: plan.work_id, work_revision: plan.work_revision, work_sha256: plan.work_sha256, plan_sha256: request.plan_sha256,
      knowledge_release_sha256: plan.knowledge_release_sha256, native_request_sha256: original.request_sha256,
      native_selection_sha256: nativeSelectionDigest, native_candidate_sha256: nativeCandidateDigest, native_release_sha256: s.release_sha256, native_artifact_sha256: s.artifact_sha256,
      native_receipt_sha256: s.native_receipt_sha256, git_candidate: s.candidate, source_selection_sha256: recovered.receipt.selection_sha256,
      source_path: link.path, source_blob_sha256: change.after_sha256, certificate_sha256: evidence.input_sha256,
      stage_delivery_id: link.delivery_id, stage_record_sha256: link.stage_record_sha256, stage_envelope_sha256: evidence.envelope_sha256,
      stage_candidate_sha256: evidence.candidate_sha256, assignment: evidence.assignment, profile: proof.profile, proof_sha256: proof.receipt_sha256, check_outcome: proof.check_outcome };
    const latest = await nativeOriginal(this.port, subject, request);
    requireValue(eq(original, latest.original), 'native original changed');
    await this.port.assertCurrent(subject, request, 'read');
    return this.store.atomic(() => {
      requireValue(eq(policy(), link), 'link authority changed');
      requireValue(eq(stageFence, this.stage.historicalFence(subject, link.delivery_id, STAGE)), 'stage authority changed');
      requireValue(stageFence.record_sha256 === link.stage_record_sha256, 'stage evidence changed');
      const encoded = canonicalJson(record);
      const row = this.store.sql.exec('SELECT record,record_sha256 FROM research_delta_w6_attribution_v1 WHERE original=?', key)[0];
      if (row) {
        requireValue(sha(row.record) === row.record_sha256 && row.record === encoded, 'original attribution conflict');
      } else {
        requireValue(action === 'attach', 'no retained attribution');
        this.store.sql.exec('INSERT INTO research_delta_w6_attribution_v1 VALUES(?,?,?)', key, encoded, sha(encoded));
      }
      return record;
    });
  }
}
