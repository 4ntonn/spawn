import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { boundedFile, runPinnedVerifier } from '../../handoff.mjs';
import { isLiveUint8Array, prepareDelta, readDeltaFiles } from '../verify.mjs';

const readPolicy = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const delta = readPolicy('./profile.json');
const engine = readPolicy('../../openvm/profile.json');
const key = fileURLToPath(new URL('../../openvm/fixtures/app.vk', import.meta.url));
export const DELTA_OPENVM_PROFILE = delta.profile;

export async function verifyDeltaOpenVmBytes(work) {
  let delivery, stage, input, artifact, receipt, localVerifier;
  try {
    if (work === null || typeof work !== 'object') throw Error();
    ({ delivery, stage, input, artifact, receipt, localVerifier } = work);
  } catch {
    throw Error('wrong selected Delta candidate bytes');
  }
  if (!isLiveUint8Array(receipt) || !receipt.length || receipt.length > 8 * 1024 * 1024)
    throw Error('wrong Delta receipt size');
  const proof = Buffer.from(receipt);
  const { expectedJournal, original } = await prepareDelta(delivery, stage, input, artifact);
  runPinnedVerifier(localVerifier, engine.verifierSha256,
    [key, engine.verifyingKeySha256, delta.exeCommit, expectedJournal.toString('hex')], proof, 'Delta OpenVM application proof');
  return { ...original, profile: delta.profile, exe_commit: delta.exeCommit,
    receipt_sha256: 'sha256:' + createHash('sha256').update(proof).digest('hex'), verdict: 'execution_verified' };
}

export function verifyDeltaOpenVmDelivery(deliveryPath, stage, inputPath, resultPath, receiptPath, localVerifier) {
  return verifyDeltaOpenVmBytes({ ...readDeltaFiles(deliveryPath, stage, inputPath, resultPath),
    receipt: boundedFile(receiptPath, 8 * 1024 * 1024), localVerifier });
}
