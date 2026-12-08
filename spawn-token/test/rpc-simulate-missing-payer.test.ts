import { Connection, Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { LaunchError } from '../src/metadata.js';
import { createSolanaRpcAdapters } from '../src/rpc.js';

describe('createSolanaRpcAdapters simulateAndQuote missing feePayer guard', () => {
  it('throws LaunchError(MISSING_PAYER) instead of raw compileMessage Error when feePayer is absent', async () => {
    const connection = {} as Connection;
    const { launch } = createSolanaRpcAdapters(connection);
    const tx = new Transaction({
      recentBlockhash: '11111111111111111111111111111111',
    }).add(
      SystemProgram.transfer({
        fromPubkey: Keypair.generate().publicKey,
        toPubkey: Keypair.generate().publicKey,
        lamports: 1,
      }),
    );

    await expect(launch.simulateAndQuote(tx)).rejects.toSatisfy(
      (err: unknown) => err instanceof LaunchError && err.code === 'MISSING_PAYER',
    );
  });

  it('throws LaunchError(MISSING_PAYER) for null or undefined transaction inputs', async () => {
    const connection = {} as Connection;
    const { launch } = createSolanaRpcAdapters(connection);
    for (const invalid of [null, undefined]) {
      await expect(
        launch.simulateAndQuote(invalid as unknown as Transaction),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof LaunchError && err.code === 'MISSING_PAYER',
      );
    }
  });
});
