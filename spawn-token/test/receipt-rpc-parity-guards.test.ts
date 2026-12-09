import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, Transaction, type AccountInfo } from '@solana/web3.js';
import { BorshAccountsCoder, BN, type Idl } from '@coral-xyz/anchor';
import { MintLayout, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { bondingCurvePda, pumpIdl, PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { prepareLaunch } from '../src/launch.js';
import { verifyLaunchReceipt } from '../src/receipt.js';
import type { ReceiptRpc } from '../src/types.js';
import { clock, input, rpc } from './fixtures.js';

const wallet = Keypair.fromSeed(new Uint8Array(32).fill(41));
const mint = Keypair.fromSeed(new Uint8Array(32).fill(43));
const account = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({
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

describe('verifyLaunchReceipt RPC nullish, executable, and snapshot parity guards', () => {
  it('rejects omitted or non-boolean executable flags on mint and bonding curve accounts', async () => {
    for (const badExecutable of [undefined, null, 0, '', 'false']) {
      const fMint = await makeFixture();
      fMint.provider.getAccount = async address =>
        address === fMint.launch.mint_address
          ? ({ ...account(fMint.mintData, TOKEN_2022_PROGRAM_ID), executable: badExecutable as any })
          : address === fMint.curve
            ? account(fMint.curveData, PUMP_PROGRAM_ID)
            : null;
      expect(await verifyLaunchReceipt(fMint.launch, fMint.signature, fMint.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'MINT_OWNER_MISMATCH',
      });

      const fCurve = await makeFixture();
      fCurve.provider.getAccount = async address =>
        address === fCurve.launch.mint_address
          ? account(fCurve.mintData, TOKEN_2022_PROGRAM_ID)
          : address === fCurve.curve
            ? ({ ...account(fCurve.curveData, PUMP_PROGRAM_ID), executable: badExecutable as any })
            : null;
      expect(await verifyLaunchReceipt(fCurve.launch, fCurve.signature, fCurve.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'BONDING_CURVE_OWNER_MISMATCH',
      });
    }
  });

  it('rejects falsy non-null RPC payloads instead of treating them as inconclusive', async () => {
    for (const falsy of [false, 0, '']) {
      const fStatus = await makeFixture();
      fStatus.provider.getSignatureStatus = async () => falsy as any;
      expect(await verifyLaunchReceipt(fStatus.launch, fStatus.signature, fStatus.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'INVALID_STATUS_SLOT',
      });

      const fTx = await makeFixture();
      fTx.provider.getTransaction = async () => falsy as any;
      expect(await verifyLaunchReceipt(fTx.launch, fTx.signature, fTx.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'FINALITY_SLOT_MISMATCH',
      });

      const fMint = await makeFixture();
      fMint.provider.getAccount = async address =>
        address === fMint.launch.mint_address
          ? (falsy as any)
          : address === fMint.curve
            ? account(fMint.curveData, PUMP_PROGRAM_ID)
            : null;
      expect(await verifyLaunchReceipt(fMint.launch, fMint.signature, fMint.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'MINT_OWNER_MISMATCH',
      });

      const fCurve = await makeFixture();
      fCurve.provider.getAccount = async address =>
        address === fCurve.launch.mint_address
          ? account(fCurve.mintData, TOKEN_2022_PROGRAM_ID)
          : address === fCurve.curve
            ? (falsy as any)
            : null;
      expect(await verifyLaunchReceipt(fCurve.launch, fCurve.signature, fCurve.provider, clock)).toEqual({
        status: 'rejected',
        reason: 'BONDING_CURVE_OWNER_MISMATCH',
      });
    }
  });

  it('snapshots status and observation once so a mutating observation.slot getter cannot query stale slots or forge receipt.slot', async () => {
    const f = await makeFixture();
    const baseTx = (await f.provider.getTransaction(f.signature))!;
    let statusSlotReads = 0;
    let obsSlotReads = 0;
    const queriedSlots: number[] = [];

    f.provider.getSignatureStatus = async () => {
      const status = { confirmation_status: 'finalized' as const, err: null };
      Object.defineProperty(status, 'slot', {
        enumerable: true,
        get() {
          statusSlotReads += 1;
          return statusSlotReads === 1 ? 123 : 999_999;
        },
      });
      return status as any;
    };

    f.provider.getTransaction = async () => {
      const obs = {
        message_base64: baseTx.message_base64,
        signatures: baseTx.signatures,
        meta_err: null,
      };
      Object.defineProperty(obs, 'slot', {
        enumerable: true,
        get() {
          obsSlotReads += 1;
          if (obsSlotReads === 1) return 123;
          if (obsSlotReads <= 3) return 0;
          return 999_999;
        },
      });
      return obs as any;
    };

    const origGetAccount = f.provider.getAccount;
    f.provider.getAccount = async (address, minSlot) => {
      queriedSlots.push(minSlot);
      return origGetAccount(address, minSlot);
    };

    const result = await verifyLaunchReceipt(f.launch, f.signature, f.provider, clock);
    expect(statusSlotReads).toBe(1);
    expect(obsSlotReads).toBe(1);
    expect(queriedSlots).toEqual([123, 123]);
    expect(result.status).toBe('finalized');
    if (result.status === 'finalized') {
      expect(result.receipt.slot).toBe(123);
    }
  });
});
