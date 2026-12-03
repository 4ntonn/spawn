import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boundedFile, readHandoff, runPinnedVerifier } from '../handoff.mjs';

const policy = JSON.parse(readFileSync(new URL('./profile.json', import.meta.url), 'utf8'));
const verifyingKey = fileURLToPath(new URL('./fixtures/app.vk', import.meta.url));

export async function verifyOpenVmDelivery(delivery, stage, input, artifact, proof, localVerifier) {
  const prepared = await readHandoff(delivery, stage, input, artifact);
  const receipt = boundedFile(proof, 8 * 1024 * 1024);
  return verifyOpenVmReceipt(prepared, receipt, localVerifier);
}

export function verifyOpenVmReceipt({ original, expectedJournal }, receipt, localVerifier) {
  runPinnedVerifier(localVerifier, policy.verifierSha256, [
    verifyingKey, policy.verifyingKeySha256, policy.exeCommit, expectedJournal.toString('hex'),
  ], receipt, 'OpenVM application proof');
  return { ...original, profile: policy.profile, exe_commit: policy.exeCommit,
    receipt_sha256: 'sha256:' + createHash('sha256').update(receipt).digest('hex'), verdict: 'execution_verified' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 8) throw Error('usage: verify.mjs DELIVERY STAGE INPUT ARTIFACT APP_PROOF LOCAL_VERIFIER');
    console.log(JSON.stringify(await verifyOpenVmDelivery(...process.argv.slice(2))));
  } catch (error) {
    process.stderr.write(error.message + '\n'); process.exitCode = 1;
  }
}
