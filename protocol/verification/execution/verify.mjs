import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROFILE as RISC_ZERO_PROFILE, run } from './handoff.mjs';

export const OPENVM_PROFILE = 'spawn.execution.count-lf.openvm-2.1.0-app.v1';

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
    default:
      throw Error('unsupported execution proof profile');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.stdout.write(JSON.stringify(await verifyDelivery(...process.argv.slice(2))) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
