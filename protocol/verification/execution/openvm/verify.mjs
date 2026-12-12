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
const getTypedArrayLength = Object.getOwnPropertyDescriptor(TypedArrayProto, 'length').get;
const typedArraySet = TypedArrayProto.set;

// Same 8 MiB ceiling the file entry point (boundedFile) and the RISC Zero
// receipt path enforce; without it this byte entry point copies an unbounded
// receipt and hex-encodes an unbounded journal into the verifier argv.
const MAX_BYTES = 8 * 1024 * 1024;

function snapshotBytes(value, label) {
  let out;
  try {
    if (getTypedArrayTag.call(value) !== 'Uint8Array') throw TypeError('not Uint8Array');
    const length = getTypedArrayLength.call(value);
    if (length > MAX_BYTES) throw RangeError('too large');
    out = Buffer.allocUnsafe(length);
    typedArraySet.call(out, value);
  } catch {
    throw Error(`invalid ${label}: expected non-detached Uint8Array`);
  }
  return out;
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
  try {
    if (process.argv.length !== 8) throw Error('usage: verify.mjs DELIVERY STAGE INPUT ARTIFACT APP_PROOF LOCAL_VERIFIER');
    console.log(JSON.stringify(await verifyOpenVmDelivery(...process.argv.slice(2))));
  } catch (error) {
    process.stderr.write(error.message + '\n'); process.exitCode = 1;
  }
}
