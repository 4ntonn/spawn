import { createHash } from 'node:crypto';
import { canonicalJson } from '../../spawn-backend/src/core/research-exchange.mjs';
import { receiptProfile, replayDeliveryBytes } from './evaluate.mjs';
import { verifyDeliveryBytes } from './verify.mjs';

const version = 'spawn.research.stage-execution-evidence.v1';
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const isRef = text => typeof text === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(text);

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get;
const typedArraySet = typedArrayPrototype.set;

function bytes(value, limit) {
  try {
    if (typedArrayTag.call(value) !== 'Uint8Array') throw Error();
    const length = typedArrayLength.call(value);
    if (length > limit) throw Error();
    // %TypedArray%.prototype.set copies via internal slots and rejects both detached
    // ArrayBuffers and out-of-bounds views backed by resized ArrayBuffers.
    const out = Buffer.allocUnsafe(length);
    typedArraySet.call(out, value);
    return out;
  } catch {
    throw Error('invalid stage evidence bytes');
  }
}

// resolveStage is a trusted, synchronous host port in the workbench transaction.
// evaluate/attach/reverify return the receiver's frozen selection and policy.
// read returns true only for a currently authorized historical disclosure.
export class ResearchStageEvidence {
  constructor(workspace, resolveStage) {
    if (typeof resolveStage !== 'function') throw Error('stage authority required');
    if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace) ||
        !workspace.store || !workspace.research) throw Error('stage workspace required');
    this.store = workspace.store;
    this.queue = workspace.research;
    this.resolveStage = resolveStage;
    this.store.sql.exec(`CREATE TABLE IF NOT EXISTS research_stage_execution_v1 (
      original TEXT PRIMARY KEY, delivery TEXT NOT NULL, stage TEXT NOT NULL,
      record TEXT NOT NULL, record_sha256 TEXT NOT NULL, proof BLOB NOT NULL, UNIQUE(delivery, stage))`);
  }

  #context(subject, deliveryId, stage) {
    if (!isRef(stage)) throw Error('invalid stage');
    // Reads the actual retained recipient packet and enforces the transport's read grant.
    const delivery = this.queue.transport.read(deliveryId, subject);
    const { kind, candidate } = delivery.payload;
    if (kind !== 'candidate' && kind !== 'correction') throw Error('expected a candidate delivery');
    const original = canonicalJson([delivery.source, delivery.target, delivery.assignment,
      stage, candidate.candidate_id, candidate.revision]);
    return { deliveryId, stage, delivery, original };
  }

  #selection(action, subject, context) {
    const rawHost = this.resolveStage(action, subject, structuredClone(context));
    let hostStage, fence, hostRequirement, rule, hostProfile, verifier, hostInput, hostArtifact;
    try {
      if (!rawHost || typeof rawHost !== 'object' || Array.isArray(rawHost)) throw Error();
      ({
        stage: hostStage,
        fence,
        requirement: hostRequirement,
        rule,
        profile: hostProfile,
        verifier,
        input: hostInput,
        artifact: hostArtifact,
      } = rawHost);
    } catch {
      throw Error('stage authority denied');
    }
    if (hostStage !== context.stage || !isRef(fence)) throw Error('stage authority denied');
    const defaultRequirement = action === 'evaluate' ? 'direct_replay' : 'independent_receipt';
    const requirement = hostRequirement === undefined ? defaultRequirement : hostRequirement;
    if (requirement !== 'independent_receipt' && !(action === 'evaluate' && requirement === 'direct_replay')) {
      throw Error('invalid stage evidence requirement');
    }
    let profile;
    if (requirement === 'direct_replay') {
      if (!isRef(rule) || hostProfile !== undefined || verifier !== undefined) throw Error('invalid replay selection');
    } else {
      profile = rule === undefined && action !== 'evaluate' ? hostProfile : receiptProfile(rule, hostProfile);
      if (!isRef(profile) || typeof verifier !== 'string' || !verifier) throw Error('stage authority denied');
    }
    const input = bytes(hostInput, 4096);
    const artifact = bytes(hostArtifact, 4);
    return { input, artifact, localVerifier: verifier, profile, requirement, rule, fence,
      input_sha256: sha(input), artifact_sha256: sha(artifact) };
  }

  #load(context) {
    const row = this.store.sql.exec('SELECT delivery,record,record_sha256,proof FROM research_stage_execution_v1 WHERE original=?',
      context.original)[0];
    if (!row) return null;
    if (row.delivery !== context.deliveryId) throw Error('stage original already belongs to another delivery');
    if (typeof row.record !== 'string') throw Error('corrupt stage evidence');
    let record, proof, recordCanonical, assignmentCanonical;
    try {
      record = JSON.parse(row.record);
      proof = bytes(row.proof, 8 * 1024 * 1024);
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw Error('corrupt stage evidence');
      recordCanonical = canonicalJson(record);
      assignmentCanonical = canonicalJson(record.assignment);
    } catch { throw Error('corrupt stage evidence'); }
    if (recordCanonical !== row.record || sha(row.record) !== row.record_sha256 || assignmentCanonical !== canonicalJson(context.delivery.assignment) ||
        !isRef(record.verification?.profile) || !isRef(record.verification?.rule) ||
        record.version !== version || record.delivery_id !== row.delivery || record.stage !== context.stage ||
        record.envelope_sha256 !== sha(canonicalJson(context.delivery)) ||
        record.candidate_sha256 !== sha(canonicalJson(context.delivery.payload.candidate)) ||
        record.verification?.verdict !== 'execution_verified' || record.verification.stage !== context.stage ||
        record.verification.envelope_sha256 !== record.envelope_sha256 ||
        record.verification.receipt_sha256 !== sha(proof)) throw Error('corrupt stage evidence');
    return { record, proof };
  }

  read(subject, deliveryId, stage) {
    return this.store.atomic(() => {
      const context = this.#context(subject, deliveryId, stage);
      if (this.resolveStage('read', subject, structuredClone(context)) !== true) throw Error('stage authority denied');
      return this.#load(context);
    });
  }

  #live(action, lease, subject, stage) {
    this.queue.assertLease(lease, subject);
    const context = this.#context(subject, lease.packet.delivery_id, stage);
    if (sha(canonicalJson(context.delivery)) !== lease.packet.envelope_sha256)
      throw Error('lease and inbox delivery do not match');
    return { context, selection: this.#selection(action, subject, context) };
  }

  evaluate(subject, lease, stage, receipt) {
    return this.#admit('evaluate', subject, lease, stage, receipt);
  }

  attach(subject, lease, stage, receipt) {
    return this.#admit('attach', subject, lease, stage, receipt);
  }

  async #admit(action, subject, originalLease, stage, receipt) {
    let lease;
    try {
      if (!originalLease || typeof originalLease !== 'object' || Array.isArray(originalLease)) throw Error();
      lease = structuredClone(originalLease);
    } catch {
      throw Error('invalid stage lease');
    }
    const { context, selection } = this.store.atomic(() => this.#live(action, lease, subject, stage));
    const original = { ...selection, delivery: context.delivery, stage };
    const checkCurrent = () => {
      const current = this.#live(action, lease, subject, stage);
      for (const key of ['requirement', 'rule', 'profile', 'localVerifier', 'fence', 'input_sha256', 'artifact_sha256']) {
        if (current.selection[key] !== selection[key]) throw Error('stage selection changed');
      }
      return current.context;
    };
    if (selection.requirement === 'direct_replay') {
      if (receipt !== undefined) throw Error('receipt supplied for direct replay');
      const verification = await replayDeliveryBytes(selection.rule, original);
      return this.store.atomic(() => {
        checkCurrent();
        return { delivery_id: context.deliveryId, stage, verification };
      });
    }
    const proof = bytes(receipt, 8 * 1024 * 1024);
    const verification = await verifyDeliveryBytes(selection.profile, { ...original, receipt: proof });
    const record = { version, delivery_id: context.deliveryId, stage, assignment: context.delivery.assignment,
      envelope_sha256: sha(canonicalJson(context.delivery)), candidate_sha256: sha(canonicalJson(context.delivery.payload.candidate)),
      input_sha256: selection.input_sha256, artifact_sha256: selection.artifact_sha256, verification };
    if (verification.envelope_sha256 !== record.envelope_sha256 || verification.stage !== stage ||
        verification.profile !== selection.profile || verification.verdict !== 'execution_verified' ||
        verification.receipt_sha256 !== sha(proof)) throw Error('stage proof binding mismatch');
    return this.store.atomic(() => {
      // Verification can outlive a lease, grant, candidate selection or local policy.
      const prior = this.#load(checkCurrent());
      if (prior) {
        if (canonicalJson(prior.record) !== canonicalJson(record)) throw Error('stage original conflict');
        return prior.record;
      }
      const encoded = canonicalJson(record);
      this.store.sql.exec('INSERT INTO research_stage_execution_v1 VALUES(?,?,?,?,?,?)',
        context.original, context.deliveryId, stage, encoded, sha(encoded), proof);
      return record;
    });
  }

  #historical(subject, deliveryId, stage) {
    const context = this.#context(subject, deliveryId, stage);
    const selection = this.#selection('reverify', subject, context);
    const retained = this.#load(context);
    if (!retained || selection.profile !== retained.record.verification.profile ||
        (selection.rule !== undefined && selection.rule !== retained.record.verification.rule) ||
        selection.input_sha256 !== retained.record.input_sha256 ||
        selection.artifact_sha256 !== retained.record.artifact_sha256) throw Error('historical stage selection mismatch');
    return { context, selection, retained };
  }

  // Compose a dependent commit with the same live historical verifier selection.
  // A change of grant epoch, local executable or exact authorized bytes changes this fence.
  historicalFence(subject, deliveryId, stage) {
    return this.store.atomic(() => {
      const { context, selection, retained } = this.#historical(subject, deliveryId, stage);
      if (this.resolveStage('read', subject, structuredClone(context)) !== true) throw Error('stage authority denied');
      return { record_sha256: sha(canonicalJson(retained.record)), profile: selection.profile,
        rule: selection.rule ?? retained.record.verification.rule, requirement: selection.requirement ?? 'independent_receipt',
        verifier: selection.localVerifier, fence: selection.fence,
        input_sha256: selection.input_sha256, artifact_sha256: selection.artifact_sha256,
        receipt_sha256: retained.record.verification.receipt_sha256 };
    });
  }

  async reverify(subject, deliveryId, stage) {
    const { context, selection, retained } = this.store.atomic(() => this.#historical(subject, deliveryId, stage));
    const verdict = await verifyDeliveryBytes(selection.profile, {
      ...selection, delivery: context.delivery, stage, receipt: retained.proof,
    });
    if (canonicalJson(verdict) !== canonicalJson(retained.record.verification)) throw Error('historical stage proof mismatch');
    // Recheck current historical access after the asynchronous verifier has finished.
    return this.store.atomic(() => {
      const latest = this.read(subject, deliveryId, stage);
      const policy = this.#selection('reverify', subject, context);
      if (!latest || canonicalJson(latest.record) !== canonicalJson(retained.record) ||
          policy.profile !== selection.profile || policy.rule !== selection.rule || policy.fence !== selection.fence ||
          policy.localVerifier !== selection.localVerifier || policy.input_sha256 !== selection.input_sha256 ||
          policy.artifact_sha256 !== selection.artifact_sha256) throw Error('historical stage changed');
      return latest.record;
    });
  }
}
