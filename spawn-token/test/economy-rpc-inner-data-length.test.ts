import { describe, expect, it } from 'vitest';
import { Keypair, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { createEconomyRpcAdapter } from '../src/economy/rpc.js';
import { LaunchError } from '../src/metadata.js';

function makeTx(innerData: unknown) {
  const payer = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  return {
    slot: 42,
    transaction: {
      signatures: ['sig1'],
      message: {
        getAccountKeys: () => ({
          length: 2,
          get: (index: number) => (index === 0 ? payer : index === 1 ? program : undefined),
        }),
        compiledInstructions: [
          { programIdIndex: 1, accountKeyIndexes: [0], data: new Uint8Array([1, 2, 3]) },
        ],
        isAccountSigner: (index: number) => index === 0,
        isAccountWritable: (index: number) => index === 0,
      },
    },
    meta: {
      err: null,
      fee: 5000,
      loadedAddresses: undefined,
      preBalances: [100_000, 1],
      postBalances: [95_000, 1],
      innerInstructions: [
        { index: 0, instructions: [{ programIdIndex: 1, accounts: [0], data: innerData }] },
      ],
    },
  };
}

describe('createEconomyRpcAdapter inner instruction data length guard', () => {
  it('refuses inner data too long to be a fee-distribution instruction before bs58 decoding it', async () => {
    // bs58 decoding is quadratic in input length: a 60,000-character
    // string took ~36s to decode locally. The adapter must refuse on
    // length, with the same typed error as malformed data, instead of
    // paying the decode for a hostile or corrupted RPC response.
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx('z'.repeat(4097)),
    } as unknown as Connection);
    await expect(adapter.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
    await expect(adapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_INNER_INSTRUCTION_DATA',
    });
  });

  it('still decodes event-sized inner data at and below the bound', async () => {
    const payload = Buffer.alloc(500, 7);
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx(bs58.encode(payload)),
    } as unknown as Connection);
    const result = await adapter.getFeeTransaction('sig1');
    expect(result?.inner_instructions).toHaveLength(1);
    expect(result?.inner_instructions?.[0]?.data_base64).toBe(payload.toString('base64'));

    const atBound = createEconomyRpcAdapter({
      getTransaction: async () => makeTx('z'.repeat(4096)),
    } as unknown as Connection);
    const boundResult = await atBound.getFeeTransaction('sig1');
    expect(boundResult?.inner_instructions).toHaveLength(1);
  });
});
