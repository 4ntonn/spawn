import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedFile, prepare, PROFILE, readDelivery, RULE } from './handoff.mjs';
import { prepareDelta, RULE as DELTA_RULE } from './delta/verify.mjs';
import { DELTA_OPENVM_PROFILE, DELTA_RISC_ZERO_PROFILE, OPENVM_PROFILE, verifyDelivery } from './verify.mjs';

const profiles = new Map([
  [RULE, [PROFILE, OPENVM_PROFILE]],
  [DELTA_RULE, [DELTA_RISC_ZERO_PROFILE, DELTA_OPENVM_PROFILE]],
]);

export function receiptProfile(rule, override) {
  const approved = profiles.get(rule);
  if (!approved) throw Error('unsupported receiver rule');
  if (override === undefined) return approved[0];
  if (!approved.includes(override)) throw Error('unsupported receipt profile for receiver rule');
  return override;
}

const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function replayDelta(input) {
  const script = fileURLToPath(new URL('./delta/baseline.py', import.meta.url));
  const child = spawnSync('python3', ['-E', '-S', '-B', script, '-'], {
    input, encoding: 'utf8', timeout: 10000, maxBuffer: 4096,
  });
  if (child.error) throw child.error;
  if (child.status !== 0 || !['0\n', '1\n'].includes(child.stdout)) throw Error('Delta replay checker failed');
  return Number(child.stdout.trim());
}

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

export async function replayDeliveryBytes(rule, work) {
  if (!profiles.has(rule)) throw Error('unsupported receiver rule');
  let delivery, stage, input, artifact, originalDelivery, selected, claimed;
  try {
    if (work === null || typeof work !== 'object') throw Error();
    ({ delivery, stage, input, artifact } = work);
    selected = snapshotBytes(input, 0, 4096, 'invalid execution input');
    claimed = snapshotBytes(artifact, 4, 4, 'invalid execution input');
    originalDelivery = structuredClone(delivery);
  } catch {
    throw Error('invalid execution input');
  }
  const delta = rule === DELTA_RULE;
  const { original } = await (delta ? prepareDelta : prepare)(originalDelivery, stage, selected, claimed);
  const observed = delta ? replayDelta(selected) : selected.reduce((count, byte) => count + Number(byte === 10), 0);
  if (observed !== claimed.readUInt32LE()) throw Error('direct replay disagrees with claimed artifact');
  return { ...original, input_sha256: digest(selected), artifact_sha256: digest(claimed), verdict: 'direct_replay_matched' };
}

export async function evaluateFiles(rule, deliveryPath, stage, inputPath, artifactPath, ...options) {
  if (options.length === 0) {
    return replayDeliveryBytes(rule, { delivery: readDelivery(deliveryPath), stage,
      input: boundedFile(inputPath, 4096), artifact: boundedFile(artifactPath, 4) });
  }
  if (options[0] !== '--require-receipt' || ![3, 4].includes(options.length)) {
    throw Error('expected --require-receipt RECEIPT LOCAL_VERIFIER [PROFILE]');
  }
  return verifyDelivery(receiptProfile(rule, options[3]), deliveryPath, stage, inputPath, artifactPath, options[1], options[2]);
}

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a file
// alias or a checkout reached through a directory alias compared unequal here and the CLI
// exited 0 without returning a verdict.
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
  try { process.stdout.write(JSON.stringify(await evaluateFiles(...process.argv.slice(2))) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
