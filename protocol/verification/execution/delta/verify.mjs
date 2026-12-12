import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedFile, readDelivery, runPinnedVerifier } from '../handoff.mjs';
import { canonicalJson, verifyEnvelope } from '../../../spawn-backend/src/core/research-exchange.mjs';

const localJson = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const mission = localJson('./mission.json');
const profile = localJson('./profile.json');
const sha = bytes => createHash('sha256').update(bytes).digest();
const tagged = bytes => 'sha256:' + sha(bytes).toString('hex');
export const DELTA_RISC_ZERO_PROFILE = profile.profile;
export const RULE = mission.rule;
export const STAGE = 'delta-w6-collinear';
export const MISSION_SHA256 = tagged(canonicalJson(mission));
export const POLICY_SHA256 = tagged(canonicalJson({ mission_sha256: MISSION_SHA256, rule: mission.rule }));
export const STATEMENT_SHA256 = tagged(mission.statement);
export const MAX_INPUT = 105;
const MAX_RECEIPT = 8 * 1024 * 1024;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const viewBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer').get;
const viewOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset').get;
const viewLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get;
export function snapshotDeltaBytes(value, min, max, message) {
  try {
    if (typedArrayTag.call(value) !== 'Uint8Array') throw Error();
    const length = viewLength.call(value);
    if (length < min || length > max) throw Error();
    // Intrinsic view metadata and a fresh view keep validation and copying together.
    const view = new Uint8Array(viewBuffer.call(value), viewOffset.call(value), length);
    return Buffer.from(view);
  } catch {
    throw Error(message);
  }
}

export async function prepareDelta(delivery, stage, input, artifact) {
  // Keep one byte snapshot for the whole verification, including async envelope validation.
  const candidateBytes = snapshotDeltaBytes(input, 1, MAX_INPUT, 'wrong selected Delta candidate bytes');
  const result = snapshotDeltaBytes(artifact, 4, 4, 'invalid Delta result');
  let originalDelivery;
  try {
    originalDelivery = structuredClone(delivery);
  } catch {
    throw Error('expected Delta candidate delivery');
  }
  const inputDigest = sha(candidateBytes);
  const { envelope, envelope_sha256 } = await verifyEnvelope(originalDelivery, tagged);
  const payload = envelope?.payload;
  if (!payload || typeof payload !== 'object' || !['candidate', 'correction'].includes(payload.kind)) {
    throw Error('expected Delta candidate delivery');
  }
  if (stage !== STAGE) throw Error('unsupported Delta stage');
  const candidate = payload.candidate;
  if (!candidate || typeof candidate !== 'object' ||
      candidate.checker_policy_sha256 !== POLICY_SHA256 || candidate.statement_sha256 !== STATEMENT_SHA256) {
    throw Error('unapproved Delta rule or statement');
  }
  const source = candidate.source;
  if (!source || typeof source !== 'object' ||
      source.kind !== 'file' || source.manifest_ref !== mission.mission_id || source.manifest_sha256 !== MISSION_SHA256) {
    throw Error('wrong Delta mission manifest');
  }
  if (source.sha256 !== 'sha256:' + inputDigest.toString('hex') || source.size_bytes !== candidateBytes.length) {
    throw Error('wrong selected Delta candidate bytes');
  }
  if (result.readUInt32LE() > 1) throw Error('invalid Delta result');
  const original = { envelope_sha256, rule: mission.rule, stage };
  const context = sha('SPAWN execution receipt v1\0' + canonicalJson(original));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(candidateBytes.length);
  return {
    original: { ...original, mission_sha256: MISSION_SHA256, candidate_sha256: tagged(canonicalJson(candidate)),
      input_sha256: source.sha256, artifact_sha256: tagged(result), check_outcome: result.readUInt32LE() ? 'pass' : 'reject' },
    guestInput: Buffer.concat([context, len, candidateBytes]),
    expectedJournal: Buffer.concat([context, inputDigest, result]),
  };
}

export function readDeltaFiles(deliveryPath, stage, inputPath, resultPath) {
  return { delivery: readDelivery(deliveryPath), stage, input: boundedFile(inputPath, MAX_INPUT), artifact: boundedFile(resultPath, 4) };
}

export async function verifyDeltaRiscZeroBytes(work) {
  let delivery, stage, input, artifact, receipt, localVerifier;
  try {
    if (work === null || typeof work !== 'object') throw Error();
    ({ delivery, stage, input, artifact, receipt, localVerifier } = work);
  } catch {
    throw Error('wrong selected Delta candidate bytes');
  }
  const proof = snapshotDeltaBytes(receipt, 1, MAX_RECEIPT, 'wrong Delta receipt size');
  const { original, expectedJournal } = await prepareDelta(delivery, stage, input, artifact);
  runPinnedVerifier(localVerifier, profile.verifier_sha256, [profile.image_id, expectedJournal.toString('hex')], proof, 'Delta native receipt');
  return { ...original, profile: DELTA_RISC_ZERO_PROFILE, image_id: profile.image_id,
    receipt_sha256: tagged(proof), verdict: 'execution_verified' };
}

export async function verifyDeltaRiscZeroDelivery(deliveryPath, stage, inputPath, resultPath, receiptPath, localVerifier) {
  return verifyDeltaRiscZeroBytes({ ...readDeltaFiles(deliveryPath, stage, inputPath, resultPath),
    receipt: boundedFile(receiptPath, MAX_RECEIPT), localVerifier });
}

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a file
// alias or a checkout reached through a directory alias compared unequal here and the CLI
// exited 0 without producing the guest input or a verdict.
function isCliEntry(entryArg) {
  if (import.meta.main === true) return true;
  if (!entryArg || process.execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // Preloads and the entry module can share a file but have distinct URL
  // suffixes. Compare those before fileURLToPath drops the query and fragment.
  const suffix = href => href.match(/[?#].*$/)?.[0] ?? '';
  let entryPath = entryArg, entrySuffix = '';
  if (entryArg.startsWith('file:')) {
    try {
      const url = new URL(entryArg);
      entrySuffix = suffix(url.href);
      entryPath = fileURLToPath(url);
    } catch { return false; }
  }
  if (suffix(import.meta.url) !== entrySuffix) return false;
  const self = fileURLToPath(import.meta.url), entry = resolve(entryPath);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}

if (isCliEntry(process.argv[1])) {
  try {
    const [action, ...args] = process.argv.slice(2);
    if (action === 'input' && args.length === 4) {
      const { delivery, stage, input, artifact } = readDeltaFiles(...args);
      process.stdout.write((await prepareDelta(delivery, stage, input, artifact)).guestInput);
    } else if (action === 'verify' && args.length === 6) {
      process.stdout.write(JSON.stringify(await verifyDeltaRiscZeroDelivery(...args)) + '\n');
    } else throw Error('usage: delta/verify.mjs input DELIVERY STAGE INPUT RESULT | verify DELIVERY STAGE INPUT RESULT RECEIPT LOCAL_VERIFIER');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
