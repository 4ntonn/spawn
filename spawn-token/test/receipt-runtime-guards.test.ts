import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { Keypair, PublicKey, Transaction, type AccountInfo } from '@solana/web3.js';
import { BorshAccountsCoder, BN, type Idl } from '@coral-xyz/anchor';
import { MintLayout, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { bondingCurvePda, pumpIdl, PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { prepareLaunch } from '../src/launch.js';
import { verifyLaunchReceipt } from '../src/receipt.js';
import type { Clock, ReceiptRpc } from '../src/types.js';
import { clock, input, rpc } from './fixtures.js';

const wallet = Keypair.fromSeed(new Uint8Array(32).fill(31));
const mint = Keypair.fromSeed(new Uint8Array(32).fill(33));
const account = <T extends Uint8Array = Uint8Array>(data: T, owner: PublicKey): AccountInfo<T> => ({
  data,
  owner,
  executable: false,
  lamports: 2_000_000,
  rentEpoch: 0,
});

async function makeFixture() {
  const launch = await prepareLaunch(
    { ...input, wallet_public_key: wallet.publicKey.toBase58(), mint_address: mint.publicKey.toBase58() },
    rpc(),
    clock,
  );
  const tx = Transaction.from(Buffer.from(launch.unsigned_transaction_base64, 'base64'));
  tx.partialSign(wallet, mint);
  const signature = bs58.encode(tx.signature!);
  const mintData = Buffer.alloc(166);
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: 1_000_000_000_000_000n,
      decimals: 6,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    mintData,
  );
  mintData[165] = 1;
  const fields = (pumpIdl.types.find(t => t.name === 'BondingCurve')!.type as any).fields;
  const curveRecord: Record<string, unknown> = Object.fromEntries(
    fields.map((f: any) => [f.name, f.type === 'bool' ? false : f.type === 'pubkey' ? PublicKey.default : new BN(0)]),
  );
  curveRecord.creator = wallet.publicKey;
  const curveData = await new BorshAccountsCoder(pumpIdl as Idl).encode('BondingCurve', curveRecord);
  const curve = bondingCurvePda(mint.publicKey).toBase58();
  const provider: ReceiptRpc = {
    getGenesisHash: async () => launch.expected_genesis_hash,
    getSignatureStatus: async () => ({ confirmation_status: 'finalized', err: null, slot: 123 }),
    getTransaction: async () => ({
      message_base64: launch.unsigned_message_base64,
      signatures: tx.signatures.map(s => bs58.encode(s.signature!)),
      meta_err: null,
      slot: 123,
    }),
    getAccount: async address =>
      address === launch.mint_address
        ? account(mintData, TOKEN_2022_PROGRAM_ID)
        : address === curve
          ? account(curveData, PUMP_PROGRAM_ID)
          : null,
  };
  return { launch, signature, provider, mintData, curveData, curve };
}

describe('verifyLaunchReceipt runtime boundary guards', () => {
  it('rejects unknown confirmation_status values with INVALID_SIGNATURE_STATUS instead of AWAITING_FINALITY', async () => {
    const f = await makeFixture();
    for (const badStatus of ['bogus', 123, {}]) {
      f.provider.getSignatureStatus = async () => ({
        confirmation_status: badStatus as any,
        err: null,
        slot: 123,
      });
      expect(await verifyLaunchReceipt(f.launch, f.signature, f.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'INVALID_SIGNATURE_STATUS',
      });
    }
  });

  it('rejects non-array observation.signatures with SUBMISSION_SIGNATURE_MISMATCH', async () => {
    const f = await makeFixture();
    for (const badSigs of [null, undefined, { length: 2, 0: f.signature, 1: f.signature }]) {
      const baseTx = (await f.provider.getTransaction(f.signature))!;
      f.provider.getTransaction = async () => ({ ...baseTx, signatures: badSigs as any });
      expect(await verifyLaunchReceipt(f.launch, f.signature, f.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'SUBMISSION_SIGNATURE_MISMATCH',
      });
    }
  });

  it('rejects malformed clock objects missing .now with INVALID_VERIFICATION_CLOCK', async () => {
    const f = await makeFixture();
    for (const badClock of [null, {}, { now: 'not-a-fn' }]) {
      expect(await verifyLaunchReceipt(f.launch, f.signature, f.provider, badClock as unknown as Clock)).toEqual({
        status: 'rejected',
        reason: 'INVALID_VERIFICATION_CLOCK',
      });
    }
  });

  it('rejects mint or curve accounts with malformed owner objects using specific owner mismatch reasons', async () => {
    const f1 = await makeFixture();
    f1.provider.getAccount = async address =>
      address === f1.launch.mint_address
        ? ({ ...account(f1.mintData, TOKEN_2022_PROGRAM_ID), owner: null as any })
        : address === f1.curve
          ? account(f1.curveData, PUMP_PROGRAM_ID)
          : null;
    expect(await verifyLaunchReceipt(f1.launch, f1.signature, f1.provider, clock)).toEqual({
      status: 'rejected',
      reason: 'MINT_OWNER_MISMATCH',
    });

    const f2 = await makeFixture();
    f2.provider.getAccount = async address =>
      address === f2.launch.mint_address
        ? account(f2.mintData, TOKEN_2022_PROGRAM_ID)
        : address === f2.curve
          ? ({ ...account(f2.curveData, PUMP_PROGRAM_ID), owner: {} as any })
          : null;
    expect(await verifyLaunchReceipt(f2.launch, f2.signature, f2.provider, clock)).toEqual({
      status: 'rejected',
      reason: 'BONDING_CURVE_OWNER_MISMATCH',
    });
  });

  it('snapshots genuine same-realm and cross-realm Uint8Array account data via TypedArray intrinsics', async () => {
    const f = await makeFixture();
    const sameRealmMint = new Uint8Array(f.mintData);
    const crossRealmCurve = vm.runInNewContext('new Uint8Array(src)', { src: f.curveData }) as Uint8Array;
    f.provider.getAccount = async address =>
      address === f.launch.mint_address
        ? account(sameRealmMint, TOKEN_2022_PROGRAM_ID)
        : address === f.curve
          ? account(crossRealmCurve, PUMP_PROGRAM_ID)
          : null;
    const result = await verifyLaunchReceipt(f.launch, f.signature, f.provider, clock);
    expect(result.status).toBe('finalized');
  });

  it('rejects non-Uint8Array, revoked Proxy, or OOB resized ArrayBuffer account data cleanly', async () => {
    const f1 = await makeFixture();
    f1.provider.getAccount = async address =>
      address === f1.launch.mint_address
        ? account(Array.from(f1.mintData) as unknown as Uint8Array, TOKEN_2022_PROGRAM_ID)
        : address === f1.curve
          ? account(f1.curveData, PUMP_PROGRAM_ID)
          : null;
    expect(await verifyLaunchReceipt(f1.launch, f1.signature, f1.provider, clock)).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_TRANSACTION_OR_ACCOUNT',
    });

    const f2 = await makeFixture();
    const { proxy, revoke } = Proxy.revocable(f2.curveData, {});
    revoke();
    f2.provider.getAccount = async address =>
      address === f2.launch.mint_address
        ? account(f2.mintData, TOKEN_2022_PROGRAM_ID)
        : address === f2.curve
          ? account(proxy as unknown as Uint8Array, PUMP_PROGRAM_ID)
          : null;
    expect(await verifyLaunchReceipt(f2.launch, f2.signature, f2.provider, clock)).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_TRANSACTION_OR_ACCOUNT',
    });

    const f3 = await makeFixture();
    const ResizableArrayBuffer = ArrayBuffer as unknown as new (
      byteLength: number,
      options?: { maxByteLength?: number },
    ) => ArrayBuffer & { resize(newByteLength: number): void };
    const rab = new ResizableArrayBuffer(f3.curveData.length + 16, {
      maxByteLength: f3.curveData.length + 32,
    });
    const oobView = new Uint8Array(rab, 16, f3.curveData.length);
    oobView.set(f3.curveData);
    rab.resize(8);
    f3.provider.getAccount = async address =>
      address === f3.launch.mint_address
        ? account(f3.mintData, TOKEN_2022_PROGRAM_ID)
        : address === f3.curve
          ? account(oobView, PUMP_PROGRAM_ID)
          : null;
    expect(await verifyLaunchReceipt(f3.launch, f3.signature, f3.provider, clock)).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_TRANSACTION_OR_ACCOUNT',
    });
  });
});
