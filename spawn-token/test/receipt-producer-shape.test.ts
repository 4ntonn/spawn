import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { bondingCurvePda, PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import bs58 from 'bs58';
import { receiptLinkDecision } from '../src/receipt.js';
import type { VerifiedReceipt } from '../src/types.js';

const wallet = Keypair.fromSeed(new Uint8Array(32).fill(21)).publicKey.toBase58();
const mint = Keypair.fromSeed(new Uint8Array(32).fill(23)).publicKey;
const receipt: VerifiedReceipt = {
  intent_id: 'launch_01',
  parameters_hash: 'sha256:' + 'a'.repeat(64),
  message_hash: 'sha256:' + 'b'.repeat(64),
  transaction_signature: bs58.encode(Buffer.alloc(64, 7)),
  network: 'devnet',
  genesis_hash: 'fixture_genesis',
  slot: 42,
  verified_at: '2026-12-01T00:00:00.000Z',
  wallet_public_key: wallet,
  creator_public_key: wallet,
  mint_address: mint.toBase58(),
  metadata_uri: 'https://assets.example.org/sha256-abc.json',
  metadata_hash: 'sha256:' + 'c'.repeat(64),
  pump_program: PUMP_PROGRAM_ID.toBase58(),
  token_program: TOKEN_2022_PROGRAM_ID.toBase58(),
  decimals: 6,
  bonding_curve_address: bondingCurvePda(mint).toBase58(),
  status: 'finalized',
};

describe('receiptLinkDecision producer shapes', () => {
  it('accepts a receipt in the shapes verifyLaunchReceipt produces', () => {
    expect(receiptLinkDecision(receipt)).toBe('new');
    expect(receiptLinkDecision(receipt, { ...receipt })).toBe('duplicate');
  });

  it('rejects forged hash, timestamp and metadata URI shapes', () => {
    for (const patch of [
      { parameters_hash: 'not-a-hash' },
      { message_hash: 'sha256:' + 'B'.repeat(64) },
      { metadata_hash: 'nope' },
      { verified_at: 'yesterday-ish' },
      { verified_at: '2026-12-01T00:00:00Z' },
      { metadata_uri: 'http://localhost/admin' },
      { metadata_uri: 'https://assets.example.org/' + 'a'.repeat(200) },
      { intent_id: 'a'.repeat(129) },
    ]) {
      const forged = { ...receipt, ...patch } as VerifiedReceipt;
      expect(() => receiptLinkDecision(forged)).toThrow('UNVERIFIED_RECEIPT');
      expect(() => receiptLinkDecision(receipt, forged)).toThrow('UNVERIFIED_RECEIPT');
    }
  });
});

describe('receiptLinkDecision historical metadata URLs', () => {
  it.each(['alt', 'onion'])('relinks a finalized .%s receipt without admitting a new one', suffix => {
    const stored = { ...receipt, metadata_uri: `https://assets.${suffix}/receipt.json` };
    expect(() => receiptLinkDecision(stored)).toThrow('UNVERIFIED_RECEIPT');
    expect(receiptLinkDecision({ ...stored }, stored)).toBe('duplicate');
    expect(() => receiptLinkDecision({ ...stored, slot: stored.slot + 1 }, stored)).toThrow('TOKEN_LINK_CONFLICT');
  });

  it('keeps the original URL checks during duplicate replay', () => {
    for (const uri of ['http://assets.alt/x', 'https://assets.local/x', 'https://assets.alt/x?query']) {
      const invalid = { ...receipt, metadata_uri: uri };
      expect(() => receiptLinkDecision(invalid, { ...invalid })).toThrow('UNVERIFIED_RECEIPT');
    }
  });
});
