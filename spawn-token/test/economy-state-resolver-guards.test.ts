import { describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { PublicKey, type AccountInfo } from '@solana/web3.js';
import { BN } from '@coral-xyz/anchor';
import { MintLayout, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, getPumpProgram } from '@pump-fun/pump-sdk';
import {
  createEconomyStateResolver,
  type EconomyStateConnection,
} from '../src/economy/state-resolver.js';
import type { EconomyBinding } from '../src/economy/types.js';

const mint = new PublicKey(new Uint8Array(32).fill(11));
const creator = new PublicKey(new Uint8Array(32).fill(12));
const binding: EconomyBinding = {
  economy_id: 'economy_resolver_guards',
  agent_id: 'agent_guards',
  owner_id: 'owner_guards',
  launch_intent_id: 'launch_guards',
  network: 'devnet',
  genesis_hash: 'FIXTURE_GENESIS_GUARDS',
  mint_address: mint.toBase58(),
  creator_public_key: creator.toBase58(),
  launch_signature: 'fixture_launch',
  launch_slot: 42,
};
const genesis = { devnet: binding.genesis_hash };

async function makeFixture() {
  const mintData = Buffer.alloc(166);
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: 1000000000000000n,
      decimals: 6,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    mintData,
  );
  mintData[165] = 1;
  const curveRecord = {
    virtualTokenReserves: new BN(1),
    virtualQuoteReserves: new BN(1),
    realTokenReserves: new BN(1),
    realQuoteReserves: new BN(1),
    tokenTotalSupply: new BN(1),
    complete: false,
    creator,
    isMayhemMode: false,
    isCashbackCoin: false,
    quoteMint: PublicKey.default,
    creatorFeeBps: new BN(0),
    canEditCreatorFee: false,
    isHolderReward: false,
  };
  const mintAccount: AccountInfo<Buffer> = {
    data: mintData,
    owner: TOKEN_2022_PROGRAM_ID,
    executable: false,
    lamports: 2000000,
    rentEpoch: 0,
  };
  let batchValue: unknown = [mintAccount, null, null, null];
  const connection: EconomyStateConnection = {
    getGenesisHash: vi.fn(async () => binding.genesis_hash),
    getMultipleAccountsInfoAndContext: vi.fn(async () => ({
      context: { slot: 50 },
      value: batchValue as (AccountInfo<Buffer> | null)[],
    })),
  };
  const pump = getPumpProgram(connection as never);
  const curveAccount: AccountInfo<Buffer> = {
    data: await pump.coder.accounts.encode('bondingCurve', curveRecord),
    owner: PUMP_PROGRAM_ID,
    executable: false,
    lamports: 2000000,
    rentEpoch: 0,
  };
  batchValue = [mintAccount, curveAccount, null, null];
  const resolve = createEconomyStateResolver(connection, genesis).getEconomyChainState;
  return {
    mintAccount,
    curveAccount,
    resolve,
    setBatchValue: (value: unknown) => {
      batchValue = value;
    },
  };
}

describe('economy state resolver fail-closed RPC guards', () => {
  it('fails closed on sparse, non-array, or falsy non-null optional account slots instead of assuming absent pool/sharing', async () => {
    const f = await makeFixture();
    // Baseline valid batch resolves
    expect((await f.resolve(structuredClone(binding)))?.phase).toBe('bonding_curve');

    // Sparse array missing slots 2 and 3
    const sparse = new Array<AccountInfo<Buffer> | null>(4);
    sparse[0] = f.mintAccount;
    sparse[1] = f.curveAccount;
    f.setBatchValue(sparse);
    expect(await f.resolve(structuredClone(binding))).toBeNull();

    // Explicit undefined / false / 0 / "" in pool or sharing slot
    for (const badAbsent of [undefined, false, 0, '']) {
      f.setBatchValue([f.mintAccount, f.curveAccount, badAbsent, null]);
      expect(await f.resolve(structuredClone(binding))).toBeNull();
      f.setBatchValue([f.mintAccount, f.curveAccount, null, badAbsent]);
      expect(await f.resolve(structuredClone(binding))).toBeNull();
    }

    // Non-array iterable with length === 4 yielding only 2 entries
    const fakeBatch = {
      length: 4,
      *[Symbol.iterator]() {
        yield f.mintAccount;
        yield f.curveAccount;
      },
    };
    f.setBatchValue(fakeBatch);
    expect(await f.resolve(structuredClone(binding))).toBeNull();
  });

  it('fails closed when account.executable is omitted or non-boolean falsy', async () => {
    const f = await makeFixture();
    for (const badExecutable of [undefined, null, 0, '']) {
      const malformedMint = {
        ...f.mintAccount,
        executable: badExecutable,
      } as unknown as AccountInfo<Buffer>;
      f.setBatchValue([malformedMint, f.curveAccount, null, null]);
      expect(await f.resolve(structuredClone(binding))).toBeNull();
    }
  });

  it('fails closed when account.owner is a spoofed non-PublicKey object with equals() returning true', async () => {
    const f = await makeFixture();
    const spoofedOwner = { equals: () => true } as unknown as PublicKey;
    const spoofedMint = {
      ...f.mintAccount,
      owner: spoofedOwner,
    } as AccountInfo<Buffer>;
    f.setBatchValue([spoofedMint, f.curveAccount, null, null]);
    expect(await f.resolve(structuredClone(binding))).toBeNull();
  });

  it('accepts valid PublicKey-compatible owner objects from a separate @solana/web3.js instance', async () => {
    const f = await makeFixture();
    class ForeignPublicKey {
      readonly _bn: BN;
      private readonly bytes: Buffer;
      constructor(key: PublicKey) {
        this.bytes = Buffer.from(key.toBytes());
        this._bn = new BN(this.bytes);
      }
      toBytes() {
        return Uint8Array.from(this.bytes);
      }
      toBuffer() {
        return Buffer.from(this.bytes);
      }
      toBase58() {
        return new PublicKey(this.bytes).toBase58();
      }
      equals(other: { _bn: BN }) {
        return this._bn.eq(other._bn);
      }
    }
    const foreignMint = {
      ...f.mintAccount,
      owner: new ForeignPublicKey(TOKEN_2022_PROGRAM_ID) as unknown as PublicKey,
    };
    const foreignCurve = {
      ...f.curveAccount,
      owner: new ForeignPublicKey(PUMP_PROGRAM_ID) as unknown as PublicKey,
    };
    f.setBatchValue([foreignMint, foreignCurve, null, null]);
    expect((await f.resolve(structuredClone(binding)))?.phase).toBe('bonding_curve');
  });

  it('fails closed when an oversized Buffer uses a stateful .length getter to bypass MAX_ACCOUNT_BYTES', async () => {
    const f = await makeFixture();
    const oversizedCurve = Buffer.alloc(16385);
    f.curveAccount.data.copy(oversizedCurve);
    let reads = 0;
    Object.defineProperty(oversizedCurve, 'length', {
      get() {
        reads += 1;
        return reads === 1 ? f.curveAccount.data.length : 16385;
      },
    });
    f.setBatchValue([f.mintAccount, { ...f.curveAccount, data: oversizedCurve }, null, null]);
    expect(await f.resolve(structuredClone(binding))).toBeNull();
  });

  it('snapshots genuine cross-realm Uint8Array account data via TypedArray intrinsics', async () => {
    const f = await makeFixture();
    const crossRealmMint = vm.runInNewContext('new Uint8Array(src)', {
      src: f.mintAccount.data,
    }) as Buffer;
    const crossRealmCurve = vm.runInNewContext('new Uint8Array(src)', {
      src: f.curveAccount.data,
    }) as Buffer;
    f.setBatchValue([
      { ...f.mintAccount, data: crossRealmMint },
      { ...f.curveAccount, data: crossRealmCurve },
      null,
      null,
    ]);
    expect((await f.resolve(structuredClone(binding)))?.phase).toBe('bonding_curve');
  });

  it('fails closed on revoked Proxy or OOB resized ArrayBuffer account data', async () => {
    const f = await makeFixture();
    const { proxy, revoke } = Proxy.revocable(f.mintAccount.data, {});
    revoke();
    f.setBatchValue([{ ...f.mintAccount, data: proxy }, f.curveAccount, null, null]);
    expect(await f.resolve(structuredClone(binding))).toBeNull();

    const ResizableArrayBuffer = ArrayBuffer as unknown as new (
      byteLength: number,
      options?: { maxByteLength?: number },
    ) => ArrayBuffer & { resize(newByteLength: number): void };
    const rab = new ResizableArrayBuffer(f.mintAccount.data.length + 16, {
      maxByteLength: f.mintAccount.data.length + 32,
    });
    const view = new Uint8Array(rab, 16, f.mintAccount.data.length);
    view.set(f.mintAccount.data);
    rab.resize(8);
    f.setBatchValue([
      { ...f.mintAccount, data: view as unknown as Buffer },
      f.curveAccount,
      null,
      null,
    ]);
    expect(await f.resolve(structuredClone(binding))).toBeNull();
  });
});
