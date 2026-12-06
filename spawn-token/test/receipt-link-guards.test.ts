import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, Transaction, type AccountInfo } from '@solana/web3.js';
import { BorshAccountsCoder, BN, type Idl } from '@coral-xyz/anchor';
import { MintLayout, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { bondingCurvePda, pumpIdl, PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { prepareLaunch } from '../src/launch.js';
import { LaunchError } from '../src/metadata.js';
import { receiptLinkDecision, verifyLaunchReceipt } from '../src/receipt.js';
import type { ReceiptRpc, VerifiedReceipt } from '../src/types.js';
import { clock, input, rpc } from './fixtures.js';

const wallet = Keypair.fromSeed(new Uint8Array(32).fill(21));
const mint = Keypair.fromSeed(new Uint8Array(32).fill(23));
const account = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({
  data, owner, executable: false, lamports: 2000000, rentEpoch: 0,
});

async function makeVerified() {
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
      mintAuthorityOption: 0, mintAuthority: PublicKey.default,
      supply: 1000000000000000n, decimals: 6, isInitialized: true,
      freezeAuthorityOption: 0, freezeAuthority: PublicKey.default,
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
      address === launch.mint_address ? account(mintData, TOKEN_2022_PROGRAM_ID)
        : address === curve ? account(curveData, PUMP_PROGRAM_ID) : null,
  };
  const result = await verifyLaunchReceipt(launch, signature, provider, clock);
  if (result.status !== 'finalized') throw new Error(`unexpected status ${result.status}`);
  return { launch, signature, provider, receipt: result.receipt };
}

describe('receiptLinkDecision and verification clock hardening', () => {
  it('rejects unfinalized existing receipts instead of returning duplicate', async () => {
    const { receipt } = await makeVerified();
    for (const badStatus of ['confirmed', 'failed', 'inconclusive', 'rejected', '']) {
      expect(() => receiptLinkDecision(receipt, { ...receipt, status: badStatus as any })).toThrow(LaunchError);
      expect(() => receiptLinkDecision(receipt, { ...receipt, status: badStatus as any })).toThrow('UNVERIFIED_RECEIPT');
    }
  });

  it('rejects non-object receipts and malformed or incomplete receipt fields with LaunchError', async () => {
    const { receipt } = await makeVerified();
    for (const bad of [null, undefined, [], 'bad', 123]) {
      expect(() => receiptLinkDecision(bad as unknown as VerifiedReceipt)).toThrow(LaunchError);
      expect(() => receiptLinkDecision(bad as unknown as VerifiedReceipt)).toThrow('UNVERIFIED_RECEIPT');
    }
    for (const badExisting of [null, [], 'bad', 0, false]) {
      expect(() => receiptLinkDecision(receipt, badExisting as unknown as VerifiedReceipt)).toThrow(LaunchError);
      expect(() => receiptLinkDecision(receipt, badExisting as unknown as VerifiedReceipt)).toThrow('UNVERIFIED_RECEIPT');
    }
    for (const patch of [
      { intent_id: '   ' },
      { network: 'foreign' },
      { slot: -1 },
      { slot: 1.5 },
      { decimals: -1 },
      { decimals: 9 },
      { pump_program: wallet.publicKey.toBase58() },
      { token_program: wallet.publicKey.toBase58() },
      { creator_public_key: mint.publicKey.toBase58() },
      { mint_address: 'not-a-pubkey' },
      { wallet_public_key: PublicKey.default.toBase58() },
      { transaction_signature: 'not-a-signature' },
      { metadata_uri: '' },
    ]) {
      expect(() => receiptLinkDecision({ ...receipt, ...patch } as unknown as VerifiedReceipt)).toThrow(LaunchError);
      expect(() => receiptLinkDecision(receipt, { ...receipt, ...patch } as unknown as VerifiedReceipt)).toThrow(LaunchError);
    }
  });

  it('rejects a receipt whose bonding curve is not the PDA of its mint, as verifyLaunchReceipt only produces that one', async () => {
    const { receipt } = await makeVerified();
    expect(receipt.bonding_curve_address).toBe(bondingCurvePda(mint.publicKey).toBase58());
    const otherMint = Keypair.fromSeed(new Uint8Array(32).fill(29)).publicKey;
    for (const bonding_curve_address of [
      bondingCurvePda(otherMint).toBase58(),
      mint.publicKey.toBase58(),
      wallet.publicKey.toBase58(),
      PUMP_PROGRAM_ID.toBase58(),
    ]) {
      const forged = { ...receipt, bonding_curve_address } as VerifiedReceipt;
      expect(() => receiptLinkDecision(forged)).toThrow('UNVERIFIED_RECEIPT');
      expect(() => receiptLinkDecision(receipt, forged)).toThrow('UNVERIFIED_RECEIPT');
    }
    expect(receiptLinkDecision(receipt)).toBe('new');
    expect(receiptLinkDecision(receipt, { ...receipt })).toBe('duplicate');
  });

  it('surfaces INVALID_VERIFICATION_CLOCK when clock.now() returns an invalid or non-Date value', async () => {
    const { launch, signature, provider } = await makeVerified();
    const invalidDate = await verifyLaunchReceipt(launch, signature, provider, { now: () => new Date(Number.NaN) });
    expect(invalidDate).toEqual({ status: 'rejected', reason: 'INVALID_VERIFICATION_CLOCK' });
    const nonDate = await verifyLaunchReceipt(launch, signature, provider, { now: () => '2026-10-01T00:00:00.000Z' as unknown as Date });
    expect(nonDate).toEqual({ status: 'rejected', reason: 'INVALID_VERIFICATION_CLOCK' });
  });

  it('rejects overlong transaction signatures before base58 decoding', async () => {
    const { launch, provider } = await makeVerified();
    const huge = '1'.repeat(10_000);
    expect(await verifyLaunchReceipt(launch, huge, provider, clock)).toEqual({
      status: 'rejected',
      reason: 'INVALID_TRANSACTION_SIGNATURE',
    });
  });
});
