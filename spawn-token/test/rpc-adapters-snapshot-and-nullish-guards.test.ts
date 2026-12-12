import { describe, expect, it } from 'vitest';
import { Connection, Keypair, PublicKey, Transaction, type AccountInfo } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { prepareLaunch } from '../src/launch.js';
import { createSolanaRpcAdapters } from '../src/rpc.js';
import { createEconomyRpcAdapter } from '../src/economy/rpc.js';
import { LaunchError } from '../src/metadata.js';
import { BLOCKHASH, clock, input, rpc } from './fixtures.js';

const info = (lamports: number, data: Buffer = Buffer.alloc(0)): AccountInfo<Buffer> => ({
  lamports,
  data,
  owner: PublicKey.default,
  executable: false,
  rentEpoch: 0,
});

async function makeLaunchFixture() {
  const launch = await prepareLaunch(input, rpc(), clock);
  const tx = Transaction.from(Buffer.from(launch.unsigned_transaction_base64, 'base64'));
  const message = tx.compileMessage();
  const writable = message.accountKeys.filter((_, i) => message.isAccountWritable(i)).map(k => k.toBase58());
  const payer = writable.indexOf(input.wallet_public_key);
  const mint = writable.indexOf(input.mint_address);
  const curve = writable.indexOf(tx.instructions[1]!.keys[2]!.pubkey.toBase58());
  const pre: Array<AccountInfo<Buffer> | null> = writable.map(() => info(1));
  pre[payer] = info(10_000_000);
  pre[mint] = null;
  pre[curve] = null;
  const post: Array<Record<string, any> | null> = writable.map((_, i) =>
    i === mint || i === curve
      ? {
          ...info(1_000_000, Buffer.alloc(i === mint ? 366 : 151)),
          owner: TOKEN_2022_PROGRAM_ID.toBase58(),
          data: [Buffer.alloc(i === mint ? 366 : 151).toString('base64'), 'base64'],
        }
      : { ...pre[i]!, owner: pre[i]!.owner.toBase58(), data: ['', 'base64'] },
  );
  post[payer]!.lamports = 7_990_000;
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
    message,
    writable,
    payer,
    mint,
    curve,
    pre,
    post,
    connection,
    adapters: createSolanaRpcAdapters(connection as unknown as Connection),
  };
}

function makeEconomyTx(mutate?: (tx: Record<string, any>) => void) {
  const payer = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  const tx: Record<string, any> = {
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
      innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 1, accounts: [0], data: '11' }] }],
    },
  };
  if (mutate) mutate(tx);
  return tx;
}

describe('Solana and economy RPC adapter nullish checks and single-read snapshots', () => {
  it('rejects falsy non-nullish and sparse signature-status entries in both adapters instead of returning null', async () => {
    const f = await makeLaunchFixture();
    const sparse = new Array(1);
    for (const badValues of [[false], [0], [''], sparse]) {
      f.connection.getSignatureStatuses = async () => ({ value: badValues });
      await expect(f.adapters.receipt.getSignatureStatus('sig')).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_SIGNATURE_STATUS',
      });
      const econ = createEconomyRpcAdapter({
        getSignatureStatuses: async () => ({ value: badValues }),
      } as unknown as Connection);
      await expect(econ.getSignatureStatus('sig')).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_SIGNATURE_STATUS',
      });
    }
  });

  it('snapshots signature-status confirmationStatus and err once in both adapters', async () => {
    const makeHostileStatus = () => {
      const counts = { status: 0, err: 0 };
      const entry = {
        slot: 51,
        get confirmationStatus() {
          counts.status += 1;
          return counts.status === 1 ? 'finalized' : 'tampered';
        },
        get err() {
          counts.err += 1;
          return counts.err === 1 ? null : { InstructionError: [0, 'Tampered'] };
        },
      };
      return { entry, counts };
    };

    const f = await makeLaunchFixture();
    const s1 = makeHostileStatus();
    f.connection.getSignatureStatuses = async () => ({ value: [s1.entry] });
    const res1 = await f.adapters.receipt.getSignatureStatus('sig');
    expect(res1).toEqual({ confirmation_status: 'finalized', err: null, slot: 51 });
    expect(s1.counts).toEqual({ status: 1, err: 1 });

    const s2 = makeHostileStatus();
    const econ = createEconomyRpcAdapter({
      getSignatureStatuses: async () => ({ value: [s2.entry] }),
    } as unknown as Connection);
    const res2 = await econ.getSignatureStatus('sig');
    expect(res2).toEqual({ confirmation_status: 'finalized', err: null, slot: 51 });
    expect(s2.counts).toEqual({ status: 1, err: 1 });
  });

  it('rejects falsy non-nullish and array getTransaction payloads instead of returning null, and snapshots meta.err once', async () => {
    const f = await makeLaunchFixture();
    for (const badTx of [false, 0, '', []]) {
      f.connection.getTransaction = async () => badTx;
      await expect(f.adapters.receipt.getTransaction('sig')).rejects.toThrowError(LaunchError);
      const econ = createEconomyRpcAdapter({
        getTransaction: async () => badTx,
      } as unknown as Connection);
      await expect(econ.getFeeTransaction('sig')).rejects.toThrowError(LaunchError);
    }

    let metaErrReads = 0;
    f.connection.getTransaction = async () => ({
      slot: 51,
      meta: {
        get err() {
          metaErrReads += 1;
          return metaErrReads === 1 ? null : { Custom: 99 };
        },
      },
      transaction: { message: f.message, signatures: ['sig'] },
    });
    const txRes = await f.adapters.receipt.getTransaction('sig');
    expect(txRes?.meta_err).toBeNull();
    expect(metaErrReads).toBe(1);
  });

  it('snapshots ix.data, group.index, and meta.err once in createEconomyRpcAdapter.getFeeTransaction', async () => {
    let dataReads = 0;
    let groupIndexReads = 0;
    let metaErrReads = 0;
    const econ = createEconomyRpcAdapter({
      getTransaction: async () =>
        makeEconomyTx((tx) => {
          const ix: Record<string, any> = { programIdIndex: 1, accountKeyIndexes: [0] };
          Object.defineProperty(ix, 'data', {
            enumerable: true,
            get() {
              dataReads += 1;
              return dataReads === 1 ? new Uint8Array([1, 2, 3]) : new Uint8Array([9, 9, 9]);
            },
          });
          tx.transaction.message.compiledInstructions = [ix];

          const group: Record<string, any> = {
            instructions: [{ programIdIndex: 1, accounts: [0], data: '11' }],
          };
          Object.defineProperty(group, 'index', {
            enumerable: true,
            get() {
              groupIndexReads += 1;
              return groupIndexReads === 1 ? 0 : 99;
            },
          });
          tx.meta.innerInstructions = [group];

          Object.defineProperty(tx.meta, 'err', {
            enumerable: true,
            get() {
              metaErrReads += 1;
              return metaErrReads === 1 ? null : { Custom: 7 };
            },
          });
        }),
    } as unknown as Connection);

    const parsed = await econ.getFeeTransaction('sig1');
    expect(parsed).not.toBeNull();
    expect(parsed!.instructions[0]!.data_base64).toBe(Buffer.from([1, 2, 3]).toString('base64'));
    expect(parsed!.inner_instructions![0]!.top_level_index).toBe(0);
    expect(parsed!.meta_err).toBeNull();
    expect(dataReads).toBe(1);
    expect(groupIndexReads).toBe(1);
    expect(metaErrReads).toBe(1);
  });

  it('snapshots launch RPC response fields once and rejects falsy or sparse simulation account slots', async () => {
    const f = await makeLaunchFixture();

    // Single-read executable in getProgramAccount
    let execReads = 0;
    f.connection.getAccountInfo = async () => ({
      ...info(1),
      get executable() {
        execReads += 1;
        return execReads === 1 ? true : 'forged';
      },
    });
    expect(await f.adapters.launch.getProgramAccount(input.mint_address)).toEqual({ executable: true });
    expect(execReads).toBe(1);

    // Single-read blockhash and height in getLatestBlockhash
    let bhReads = 0;
    let hReads = 0;
    f.connection.getLatestBlockhash = async () => ({
      get blockhash() {
        bhReads += 1;
        return bhReads === 1 ? BLOCKHASH : 'forged-blockhash';
      },
      get lastValidBlockHeight() {
        hReads += 1;
        return hReads === 1 ? 100 : -999;
      },
    });
    expect(await f.adapters.launch.getLatestBlockhash()).toEqual({
      blockhash: BLOCKHASH,
      last_valid_block_height: 100,
    });
    expect(bhReads).toBe(1);
    expect(hReads).toBe(1);

    // Single-read fee.value in getFeeForMessage
    let feeReads = 0;
    f.connection.getFeeForMessage = async () => ({
      context: { slot: 50 },
      get value() {
        feeReads += 1;
        return feeReads === 1 ? 10_000 : 999_999;
      },
    });
    expect(await f.adapters.launch.getFeeForMessage(f.tx.serializeMessage().toString('base64'))).toBe('10000');
    expect(feeReads).toBe(1);

    // Falsy non-nullish pre-account (false) or sparse hole in before.value must refuse rent quote
    const fFalsy = await makeLaunchFixture();
    fFalsy.pre[fFalsy.mint] = false as unknown as null;
    expect((await fFalsy.adapters.launch.simulateAndQuote(fFalsy.tx)).account_rent_lamports).toBeNull();

    const fSparse = await makeLaunchFixture();
    delete fSparse.pre[fSparse.mint];
    expect((await fSparse.adapters.launch.simulateAndQuote(fSparse.tx)).account_rent_lamports).toBeNull();

    const fSparseAfter = await makeLaunchFixture();
    delete fSparseAfter.post[fSparseAfter.mint];
    expect((await fSparseAfter.adapters.launch.simulateAndQuote(fSparseAfter.tx)).account_rent_lamports).toBeNull();
  });
});
