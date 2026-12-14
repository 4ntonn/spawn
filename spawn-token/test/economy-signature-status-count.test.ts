import { describe, expect, it } from 'vitest';
import type { Connection } from '@solana/web3.js';
import { createEconomyRpcAdapter } from '../src/economy/rpc.js';
import { LaunchError } from '../src/metadata.js';

const status = { confirmationStatus: 'finalized', err: null, slot: 50 };

function adapter(value: unknown) {
  const connection = {
    getSignatureStatuses: async () => ({ value }),
  } as unknown as Connection;
  return createEconomyRpcAdapter(connection);
}

describe('economy RPC signature status count', () => {
  it('refuses extra statuses for the one signature asked about, like the launch receipt adapter', async () => {
    await expect(adapter([status, { ...status, slot: 51 }]).getSignatureStatus('sig')).rejects.toMatchObject({
      code: 'INVALID_SIGNATURE_STATUS',
    });
    await expect(adapter([status, status]).getSignatureStatus('sig')).rejects.toThrowError(LaunchError);
  });

  it('still returns the single status and null for an empty or null entry', async () => {
    await expect(adapter([status]).getSignatureStatus('sig')).resolves.toEqual({
      confirmation_status: 'finalized',
      err: null,
      slot: 50,
    });
    await expect(adapter([]).getSignatureStatus('sig')).resolves.toBeNull();
    await expect(adapter([null]).getSignatureStatus('sig')).resolves.toBeNull();
  });
});
