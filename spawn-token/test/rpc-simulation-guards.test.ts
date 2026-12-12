import { describe, expect, it } from 'vitest';
import { Connection, PublicKey, Transaction, type AccountInfo } from '@solana/web3.js';
import { prepareLaunch } from '../src/launch.js';
import { createSolanaRpcAdapters } from '../src/rpc.js';
import { BLOCKHASH, clock, input, rpc } from './fixtures.js';

const info = (lamports: number, data: Buffer = Buffer.alloc(0)): AccountInfo<Buffer> => ({
  lamports,
  data,
  owner: PublicKey.default,
  executable: false,
  rentEpoch: 0,
});

async function makeFixture() {
  const launch = await prepareLaunch(input, rpc(), clock);
  const tx = Transaction.from(Buffer.from(launch.unsigned_transaction_base64, 'base64'));
  const message = tx.compileMessage();
  const writable = message.accountKeys.filter((_, i) => message.isAccountWritable(i));
  const payerIndex = writable.findIndex((k) => k.equals(tx.feePayer!));
  const pre: Array<AccountInfo<Buffer> | null> = writable.map((_, i) =>
    i === payerIndex ? info(10_000_000) : null,
  );
  const post: Array<Record<string, any> | null> = writable.map((k, i) =>
    i === payerIndex
      ? { ...info(10_000_000 - 10_000 - 1_000_000 * (writable.length - 1)), owner: k.toBase58(), data: ['', 'base64'] }
      : { ...info(1_000_000), owner: k.toBase58(), data: ['AAAA', 'base64'], executable: false },
  );
  const connection: Record<string, any> = {
    getGenesisHash: async () => input.expected_genesis_hash,
    getAccountInfo: async () => ({ ...info(1), executable: true }),
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100 }),
    getBlockHeight: async () => 80,
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 50 }, value: pre }),
    simulateTransaction: async () => ({ context: { slot: 50 }, value: { err: null, accounts: post } }),
    getMinimumBalanceForRentExemption: async () => 1_000_000,
    getFeeForMessage: async () => ({ context: { slot: 50 }, value: 10_000 }),
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', err: null, slot: 51 }] }),
    getTransaction: async () => ({ slot: 51, meta: { err: null }, transaction: { message, signatures: ['sig'] } }),
    getAccountInfoAndContext: async () => ({ context: { slot: 51 }, value: info(1) }),
  };
  return {
    tx,
    writable,
    payerIndex,
    pre,
    post,
    connection,
    adapters: createSolanaRpcAdapters(connection as unknown as Connection),
  };
}

describe('createSolanaRpcAdapters simulation account and program-account guards', () => {
  it('rejects a non-null payer account with missing or null lamports instead of defaulting balance to 0', async () => {
    for (const badLamports of [undefined, null]) {
      const f = await makeFixture();
      f.pre[f.payerIndex] = { ...info(10_000_000), lamports: badLamports as unknown as number };
      await expect(f.adapters.launch.simulateAndQuote(f.tx)).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'UNSAFE_RPC_LAMPORT_AMOUNT',
      });
    }
  });

  it('refuses to quote rent when simulation accounts is non-array or a new account omits boolean executable or has extra data tuple entries', async () => {
    const f1 = await makeFixture();
    const fakeArrayLike: Record<string, any> = { length: f1.writable.length };
    fakeArrayLike[f1.payerIndex] = { ...info(10_000_000 - 10_000), data: ['', 'base64'] };
    f1.connection.simulateTransaction = async () => ({ context: { slot: 50 }, value: { err: null, accounts: fakeArrayLike } });
    const q1 = await f1.adapters.launch.simulateAndQuote(f1.tx);
    expect(q1.account_rent_lamports).toBeNull();

    const f2 = await makeFixture();
    const nonPayer = f2.writable.findIndex((_, i) => i !== f2.payerIndex);
    delete f2.post[nonPayer]!.executable;
    const q2 = await f2.adapters.launch.simulateAndQuote(f2.tx);
    expect(q2.account_rent_lamports).toBeNull();

    const f3 = await makeFixture();
    f3.post[nonPayer]!.data = ['AAAA', 'base64', 'unexpected-extra'];
    const q3 = await f3.adapters.launch.simulateAndQuote(f3.tx);
    expect(q3.account_rent_lamports).toBeNull();
  });

  it('rejects non-boolean executable values in getProgramAccount with LaunchError INVALID_PROGRAM_ACCOUNT', async () => {
    for (const badExec of [1, 'true', null, undefined]) {
      const f = await makeFixture();
      f.connection.getAccountInfo = async () => ({ ...info(1), executable: badExec });
      await expect(f.adapters.launch.getProgramAccount(input.mint_address)).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_PROGRAM_ACCOUNT',
      });
    }
  });
});
