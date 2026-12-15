import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { NATIVE_MINT } from '@solana/spl-token';
import { feeSharingConfigPda } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { createEconomyPolicy, publicKey } from '../src/economy/policy.js';
import { buildUnsignedEconomyPlan } from '../src/economy/pump.js';
import { verifyEconomyFeeReceipt } from '../src/economy/receipt.js';
import { canonicalJson, sha256 } from '../src/metadata.js';
import type {
  EconomyBinding,
  EconomyChainState,
  EconomyReceiptRpc,
  UnsignedEconomyPlan,
} from '../src/economy/types.js';
import { MINT, WALLET } from './fixtures.js';

const PLATFORM = new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const SIG = bs58.encode(new Uint8Array(64).fill(21));
const CONFIG = feeSharingConfigPda(new PublicKey(MINT)).toBase58();

const baseBinding: EconomyBinding = {
  economy_id: 'economy_01',
  agent_id: 'agent_01',
  owner_id: 'owner_01',
  launch_intent_id: 'launch_01',
  network: 'devnet',
  genesis_hash: 'FAKE_GENESIS_DEVNET',
  mint_address: MINT,
  creator_public_key: WALLET,
  launch_signature: 'launch-sig',
  launch_slot: 42,
};

const policy = createEconomyPolicy({
  economy_id: baseBinding.economy_id,
  owner_id: baseBinding.owner_id,
  version: 1,
  fee_basis: 'creator_fees_received',
  basis_confirmed: true,
  approval_status: 'owner_approved',
  platform_recipient: PLATFORM,
  other_recipients: [{ address: WALLET, share_bps: 8000 }],
  allowed_actions: ['propose_fee_setup', 'propose_fee_claim'],
  max_proposal_lamports: '10000',
  max_reserved_lamports: '10000',
});

const sharing = {
  version: 2,
  status: 'active' as const,
  admin: WALLET,
  admin_revoked: true,
  shareholders: [
    { address: PLATFORM, share_bps: 2000 },
    { address: WALLET, share_bps: 8000 },
  ],
};

async function makePlan(): Promise<UnsignedEconomyPlan> {
  const state: EconomyChainState = {
    ...baseBinding,
    slot: 45,
    creator_public_key: CONFIG,
    phase: 'bonding_curve',
    holder_rewards: false,
    cashback: false,
    mayhem: false,
    quote_mint: NATIVE_MINT.toBase58(),
    sharing_config: sharing,
  };
  return buildUnsignedEconomyPlan(baseBinding, policy, state, {
    plan_id: 'plan_01',
    fee_payer: WALLET,
    action: 'distribute_creator_fees',
  });
}

async function rehashPlan(
  plan: UnsignedEconomyPlan,
  patch: Partial<UnsignedEconomyPlan>,
): Promise<UnsignedEconomyPlan> {
  const { plan_hash: _old, ...unsigned } = { ...plan, ...patch };
  return { ...unsigned, plan_hash: await sha256(canonicalJson(unsigned)) };
}

describe('economy public-key bound', () => {
  it('refuses an overlong public key before base58 decoding it', () => {
    // bs58 decoding is quadratic in input length; a 32-byte public key is
    // at most 44 base58 characters, so anything longer is refused by
    // length, not decoded first.
    expect(() => publicKey('z'.repeat(20_000))).toThrow('INVALID_PUBLIC_KEY');
  });

  it('still accepts a canonical 44-character public key', () => {
    const key = new PublicKey(Buffer.alloc(32, 0xff)).toBase58();
    expect(key).toHaveLength(44);
    expect(publicKey(key)).toBe(key);
  });

  it('still refuses the all-zero default public key', () => {
    expect(() => publicKey(PublicKey.default.toBase58())).toThrow('INVALID_PUBLIC_KEY');
  });

  it('refuses an overlong policy recipient before base58 decoding it', () => {
    expect(() =>
      createEconomyPolicy({
        economy_id: baseBinding.economy_id,
        owner_id: baseBinding.owner_id,
        version: 1,
        fee_basis: 'creator_fees_received',
        basis_confirmed: true,
        approval_status: 'owner_approved',
        platform_recipient: PLATFORM,
        other_recipients: [{ address: 'z'.repeat(20_000), share_bps: 8000 }],
        allowed_actions: ['propose_fee_setup', 'propose_fee_claim'],
        max_proposal_lamports: '10000',
        max_reserved_lamports: '10000',
      }),
    ).toThrow('INVALID_PUBLIC_KEY');
  });

  it('refuses an overlong receipt mint before base58 decoding it', async () => {
    // The mint is made consistent across binding and plan (including a
    // recomputed plan_hash) so it reaches the sharing-config derivation;
    // canonicalJson's 1,000,000-character budget admits it. Without the
    // length bound this input spends quadratic decoding time inside
    // new PublicKey(...) before being refused.
    const overlongMint = 'z'.repeat(100_000);
    const plan = await rehashPlan(await makePlan(), { mint_address: overlongMint });
    const rpc: EconomyReceiptRpc = {
      getGenesisHash: async () => baseBinding.genesis_hash,
      getSignatureStatus: async () =>
        ({ confirmation_status: 'finalized', err: null, slot: 50 }) as never,
      getFeeTransaction: async () => null,
    };
    const result = await verifyEconomyFeeReceipt(
      { ...baseBinding, mint_address: overlongMint },
      policy,
      plan,
      SIG,
      rpc,
    );
    expect(result).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_FEE_TRANSACTION_OR_EVENT',
    });
  });
});
