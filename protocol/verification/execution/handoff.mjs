import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants, openSync, closeSync, fstatSync, readSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, verifyRetainedEnvelope } from '../../spawn-backend/src/core/research-exchange.mjs';

export const PROFILE = 'spawn.execution.count-lf.risc0-3.1.0-composite.v1';
export const RULE = 'spawn.check.count-lf.v1';
const DOMAIN = 'SPAWN execution receipt v1\0';
const sha = value => createHash('sha256').update(value).digest();
const tagged = value => 'sha256:' + sha(value).toString('hex');
export const policyDigest = tagged(RULE);

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get;
const typedArraySet = typedArrayPrototype.set;

function snapshotUint8Array(value, min, max, message) {
  try {
    if (typedArrayTag.call(value) !== 'Uint8Array') throw Error();
    const length = typedArrayLength.call(value);
    if (length < min || length > max) throw Error();
    // %TypedArray%.prototype.set copies via internal slots and rejects both detached
    // ArrayBuffers and out-of-bounds views backed by resized ArrayBuffers.
    const out = Buffer.allocUnsafe(length);
    typedArraySet.call(out, value);
    return out;
  } catch {
    throw Error(message);
  }
}

function readBoundedFd(fd, limit) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.size > limit) throw Error('file exceeds profile limits');
  const bytes = Buffer.alloc(stat.size);
  let pos = 0;
  while (pos < bytes.length) {
    const count = readSync(fd, bytes, pos, bytes.length - pos, null);
    if (count === 0) throw Error('incomplete file');
    pos += count;
  }
  if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) throw Error('file changed size');
  return bytes;
}

// O_NONBLOCK so opening a FIFO (or other non-regular file) cannot block
// forever before readBoundedFd's isFile check gets to refuse it. It has no
// effect on the regular files these readers accept.
const openReadOnly = path => openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));

export function boundedFile(path, limit) {
  const fd = openReadOnly(path);
  try {
    return readBoundedFd(fd, limit);
  } finally {
    closeSync(fd);
  }
}

// The caller obtains the original delivery and stage from its own retained work.
export async function prepare(delivery, stage, input, selectedArtifact) {
  // Keep one byte snapshot for the whole verification, including async envelope validation.
  const inputBytes = snapshotUint8Array(input, 0, 4096, 'wrong fixture size');
  const artifactBytes = snapshotUint8Array(selectedArtifact, 4, 4, 'wrong fixture size');
  const { envelope, envelope_sha256 } = await verifyRetainedEnvelope(delivery, tagged);
  if (!['candidate', 'correction'].includes(envelope.payload.kind)) throw Error('expected a candidate delivery');
  if (typeof stage !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(stage)) throw Error('invalid stage');
  const candidate = envelope.payload.candidate;
  if (candidate.checker_policy_sha256 !== policyDigest) throw Error('unapproved checker policy');
  if (candidate.source.kind !== 'file' || candidate.source.size_bytes !== 4 ||
      candidate.source.sha256 !== tagged(artifactBytes)) throw Error('selected candidate bytes mismatch');
  const context = sha(DOMAIN + canonicalJson({ envelope_sha256, rule: RULE, stage }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(inputBytes.length);
  return {
    original: { envelope_sha256, stage, rule: RULE },
    guestInput: Buffer.concat([context, length, inputBytes]),
    expectedJournal: Buffer.concat([context, sha(inputBytes), artifactBytes]),
  };
}

export function readDelivery(deliveryPath) {
  const raw = UTF8_DECODER.decode(boundedFile(deliveryPath, 32769));
  const delivery = JSON.parse(raw);
  if (raw !== canonicalJson(delivery) && raw !== canonicalJson(delivery) + '\n') throw Error('expected canonical delivery JSON');
  return delivery;
}

export async function readHandoff(deliveryPath, stage, inputPath, artifactPath) {
  return prepare(readDelivery(deliveryPath), stage, boundedFile(inputPath, 4096), boundedFile(artifactPath, 4));
}

export function runPinnedVerifier(localVerifier, expectedSha256, verifierArgs, receiptBytes, name) {
  if (typeof localVerifier !== 'string' || !localVerifier ||
      typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw Error('unapproved local verifier');
  }
  // Execute the very same open inode we hashed. A renamed pathname cannot
  // substitute another program between the digest check and execution.
  const fd = openReadOnly(resolve(localVerifier));
  let verified;
  try {
    let verifierBytes;
    try {
      verifierBytes = readBoundedFd(fd, 128 * 1024 * 1024);
    } catch {
      throw Error('unapproved local verifier');
    }
    if (sha(verifierBytes).toString('hex') !== expectedSha256) throw Error('unapproved local verifier');
    verified = spawnSync('/proc/self/fd/3', verifierArgs, {
      input: receiptBytes, encoding: 'utf8', timeout: 60000, maxBuffer: 65536, stdio: ['pipe', 'pipe', 'pipe', fd],
    });
  } finally {
    closeSync(fd);
  }
  if (verified.error) throw verified.error;
  if (verified.status !== 0) throw Error(name + ' verification failed: ' + (verified.stderr || verified.signal));
}

export async function run(args) {
  const [operation, deliveryPath, stage, inputPath, artifactPath, receiptPath, verifierPath] = args;
  if (!((operation === 'input' && args.length === 5) || (operation === 'verify' && args.length === 7))) {
    throw Error('usage: handoff.mjs input DELIVERY STAGE INPUT ARTIFACT | verify DELIVERY STAGE INPUT ARTIFACT RECEIPT LOCAL_VERIFIER');
  }
  const prepared = await readHandoff(deliveryPath, stage, inputPath, artifactPath);
  if (operation === 'input') return prepared.guestInput;
  const receipt = boundedFile(receiptPath, 8 * 1024 * 1024);
  const verdict = verifyRiscZeroReceipt(prepared, receipt, verifierPath);
  return Buffer.from(JSON.stringify(verdict) + '\n');
}

export function verifyRiscZeroReceipt(prepared, receipt, verifierPath) {
  let original, expectedJournal;
  try {
    if (prepared === null || typeof prepared !== 'object') throw Error();
    ({ original, expectedJournal } = prepared);
  } catch {
    throw Error('invalid expectedJournal');
  }
  const journalBytes = snapshotUint8Array(expectedJournal, 1, 8 * 1024 * 1024, 'invalid expectedJournal');
  const receiptBytes = snapshotUint8Array(receipt, 1, 8 * 1024 * 1024, 'invalid receipt');
  // Policy ships beside the adapter. The evidence supplies neither verifier nor image ID.
  const { image_id, verifier_sha256 } = JSON.parse(readFileSync(new URL('./profile.json', import.meta.url), 'utf8'));
  runPinnedVerifier(verifierPath, verifier_sha256, [image_id, journalBytes.toString('hex')], receiptBytes, 'native receipt');
  return { ...original, profile: PROFILE, image_id, receipt_sha256: tagged(receiptBytes), verdict: 'execution_verified' };
}

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a file
// alias or a checkout reached through a directory alias compared unequal here and the CLI
// exited 0 without producing the guest input or a verdict.
function isCliEntry(entryArg) {
  if (import.meta.main === true) return true;
  if (!entryArg || process.execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // Node drops empty URL delimiters when resolving module identity.
  const moduleUrl = new URL(import.meta.url);
  let entryPath = entryArg, entrySuffix = '';
  if (entryArg.startsWith('file:')) {
    try {
      const url = new URL(entryArg);
      entrySuffix = url.search + url.hash;
      entryPath = fileURLToPath(url);
    } catch { return false; }
  }
  if (moduleUrl.search + moduleUrl.hash !== entrySuffix) return false;
  const self = fileURLToPath(moduleUrl), entry = resolve(entryPath);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}

if (isCliEntry(process.argv[1])) {
  try { process.stdout.write(await run(process.argv.slice(2))); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
