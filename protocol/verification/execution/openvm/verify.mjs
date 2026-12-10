import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedFile, readHandoff, runPinnedVerifier } from '../handoff.mjs';

const policy = JSON.parse(readFileSync(new URL('./profile.json', import.meta.url), 'utf8'));
const verifyingKey = fileURLToPath(new URL('./fixtures/app.vk', import.meta.url));

export async function verifyOpenVmDelivery(delivery, stage, input, artifact, proof, localVerifier) {
  const prepared = await readHandoff(delivery, stage, input, artifact);
  const receipt = boundedFile(proof, 8 * 1024 * 1024);
  return verifyOpenVmReceipt(prepared, receipt, localVerifier);
}

const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const getTypedArrayTag = Object.getOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag).get;
const getTypedArrayBuffer = Object.getOwnPropertyDescriptor(TypedArrayProto, 'buffer').get;
const getTypedArrayOffset = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteOffset').get;
const getTypedArrayLength = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteLength').get;
const getArrayBufferDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;

function snapshotBytes(value, label) {
  let tag, buffer, byteOffset, byteLength;
  try {
    tag = getTypedArrayTag.call(value);
    if (tag !== 'Uint8Array') throw TypeError('not Uint8Array');
    buffer = getTypedArrayBuffer.call(value);
    if (getArrayBufferDetached && Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' && getArrayBufferDetached.call(buffer)) {
      throw TypeError('detached buffer');
    }
    byteOffset = getTypedArrayOffset.call(value);
    byteLength = getTypedArrayLength.call(value);
    return Buffer.from(Uint8Array.prototype.slice.call(new Uint8Array(buffer, byteOffset, byteLength)));
  } catch {
    throw Error(`invalid ${label}: expected non-detached Uint8Array`);
  }
}

export function verifyOpenVmReceipt({ original, expectedJournal }, receipt, localVerifier) {
  const journalBytes = snapshotBytes(expectedJournal, 'expectedJournal');
  const receiptBytes = snapshotBytes(receipt, 'receipt');
  runPinnedVerifier(localVerifier, policy.verifierSha256, [
    verifyingKey, policy.verifyingKeySha256, policy.exeCommit, journalBytes.toString('hex'),
  ], receiptBytes, 'OpenVM application proof');
  return { ...original, profile: policy.profile, exe_commit: policy.exeCommit,
    receipt_sha256: 'sha256:' + createHash('sha256').update(receiptBytes).digest('hex'), verdict: 'execution_verified' };
}

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a file
// alias or a checkout reached through a directory alias compared unequal here and the CLI
// exited 0 without verifying the proof or reporting a usage error.
function isCliEntry(entryArg) {
  if (!entryArg) return false;
  const self = fileURLToPath(import.meta.url), entry = resolve(entryArg);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}

if (isCliEntry(process.argv[1])) {
  try {
    if (process.argv.length !== 8) throw Error('usage: verify.mjs DELIVERY STAGE INPUT ARTIFACT APP_PROOF LOCAL_VERIFIER');
    console.log(JSON.stringify(await verifyOpenVmDelivery(...process.argv.slice(2))));
  } catch (error) {
    process.stderr.write(error.message + '\n'); process.exitCode = 1;
  }
}
