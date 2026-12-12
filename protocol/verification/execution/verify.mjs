import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILE as RISC_ZERO_PROFILE, prepare, run, verifyRiscZeroReceipt } from './handoff.mjs';

export const DELTA_RISC_ZERO_PROFILE = 'spawn.execution.delta-w6-collinear.risc0-3.1.0-composite.v1';
export const DELTA_OPENVM_PROFILE = 'spawn.execution.delta-w6-collinear.openvm-2.1.0-app.v1';
export const OPENVM_PROFILE = 'spawn.execution.count-lf.openvm-2.1.0-app.v1';

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get;
const typedArraySet = typedArrayPrototype.set;
function snapshotBytes(value, min, max, message) {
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

/** Byte entry point for a host holding an immutable snapshot of the original work. */
export async function verifyDeliveryBytes(profile, work) {
  let delivery, stage, input, artifact, receipt, localVerifier;
  try {
    if (work === null || typeof work !== 'object') throw Error();
    ({ delivery, stage, input, artifact, receipt, localVerifier } = work);
  } catch {
    throw Error('invalid execution input');
  }
  const proof = snapshotBytes(receipt, 1, 8 * 1024 * 1024, 'invalid execution receipt size');
  const selectedInput = snapshotBytes(input, 0, 4096, 'invalid execution input');
  const selectedArtifact = snapshotBytes(artifact, 4, 4, 'invalid execution input');
  if (![DELTA_RISC_ZERO_PROFILE, DELTA_OPENVM_PROFILE, RISC_ZERO_PROFILE, OPENVM_PROFILE].includes(profile))
    throw Error('unsupported execution proof profile');
  let originalDelivery;
  try {
    originalDelivery = structuredClone(delivery);
  } catch {
    throw Error('invalid execution input');
  }
  if (profile === DELTA_RISC_ZERO_PROFILE || profile === DELTA_OPENVM_PROFILE) {
    const selected = { delivery: originalDelivery, stage, input: selectedInput, artifact: selectedArtifact,
      receipt: proof, localVerifier };
    if (profile === DELTA_RISC_ZERO_PROFILE) return (await import('./delta/verify.mjs')).verifyDeltaRiscZeroBytes(selected);
    return (await import('./delta/openvm/verify.mjs')).verifyDeltaOpenVmBytes(selected);
  }
  const prepared = await prepare(originalDelivery, stage, selectedInput, selectedArtifact);
  if (profile === RISC_ZERO_PROFILE) return verifyRiscZeroReceipt(prepared, proof, localVerifier);
  const { verifyOpenVmReceipt } = await import('./openvm/verify.mjs');
  return verifyOpenVmReceipt(prepared, proof, localVerifier);
}

export async function verifyDelivery(profile, ...paths) {
  if (paths.length !== 6) {
    throw Error('usage: verify.mjs PROFILE DELIVERY STAGE INPUT ARTIFACT RECEIPT LOCAL_VERIFIER');
  }
  // The receiver explicitly selects a profile from local policy. A receipt
  // cannot choose a provider, select a verifier, or trigger a fallback.
  switch (profile) {
    case RISC_ZERO_PROFILE:
      return JSON.parse(await run(['verify', ...paths]));
    case OPENVM_PROFILE: {
      const { verifyOpenVmDelivery } = await import('./openvm/verify.mjs');
      return verifyOpenVmDelivery(...paths);
    }
    case DELTA_RISC_ZERO_PROFILE:
      return (await import('./delta/verify.mjs')).verifyDeltaRiscZeroDelivery(...paths);
    case DELTA_OPENVM_PROFILE:
      return (await import('./delta/openvm/verify.mjs')).verifyDeltaOpenVmDelivery(...paths);
    default:
      throw Error('unsupported execution proof profile');
  }
}

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a file
// alias or a checkout reached through a directory alias compared unequal here and the CLI
// exited 0 without verifying the receipt or reporting a usage error.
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
  try { process.stdout.write(JSON.stringify(await verifyDelivery(...process.argv.slice(2))) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
