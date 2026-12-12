import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { NATIVE_MINT } from '@solana/spl-token';
import {
  buildUnsignedEconomyPlan,
  createEconomyLedger,
  createEconomyPolicy,
  economyTreasuryReport,
  reconcileEconomyFee,
} from '../src/index.js';
import { policyRecipients } from '../src/economy/pump.js';
import { normalizeEconomyPolicy } from '../src/economy/policy.js';
import type {
  EconomyBinding,
  EconomyChainState,
  EconomyLedger,
  EconomyPolicy,
  FinalizedFeeReceipt,
} from '../src/economy/types.js';
import { MINT, WALLET } from './fixtures.js';

const PLATFORM = new PublicKey(new Uint8Array(32).fill(13)).toBase58();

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

const basePolicy = createEconomyPolicy({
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

const baseState: EconomyChainState = {
  network: baseBinding.network,
  genesis_hash: baseBinding.genesis_hash,
  slot: 45,
  mint_address: baseBinding.mint_address,
  creator_public_key: WALLET,
  phase: 'bonding_curve',
  holder_rewards: false,
  cashback: false,
  mayhem: false,
  quote_mint: NATIVE_MINT.toBase58(),
  sharing_config: null,
};

const baseReceipt: FinalizedFeeReceipt = {
  receipt_id: 'r1',
  economy_id: baseBinding.economy_id,
  network: baseBinding.network,
  genesis_hash: baseBinding.genesis_hash,
  mint_address: baseBinding.mint_address,
  transaction_signature: 'sig-r1',
  slot: 50,
  event_index: 0,
  status: 'finalized',
  source: 'pump_shared_creator_distribution',
  fee_basis: 'creator_fees_received',
  eligible_received_lamports: '100',
  platform_received_lamports: '20',
  source_distributed_lamports: '100',
  source_dust_lamports: '0',
  policy_version: 1,
};

function makeInheritedRevokedPolicy(): EconomyPolicy {
  const { revoked: _omit, ...withoutRevoked } = basePolicy;
  return Object.assign(Object.create({ revoked: true }), withoutRevoked) as EconomyPolicy;
}

function makeNonEnumerableRevokedPolicy(): EconomyPolicy {
  const { revoked: _omit, ...withoutRevoked } = basePolicy;
  const policy = { ...withoutRevoked } as EconomyPolicy;
  Object.defineProperty(policy, 'revoked', { value: true, enumerable: false });
  return policy;
}

describe('economy policy own-data guards across pump and ledger callers', () => {
  it('rejects prototype-inherited and non-enumerable revoked policies in buildUnsignedEconomyPlan instead of defaulting revoked to false', async () => {
    for (const hostilePolicy of [makeInheritedRevokedPolicy(), makeNonEnumerableRevokedPolicy()]) {
      await expect(
        buildUnsignedEconomyPlan(baseBinding, hostilePolicy, baseState, {
          plan_id: 'plan_01',
          fee_payer: WALLET,
          action: 'setup_fee_sharing',
        }),
      ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' });
    }
  });

  it('rejects prototype-inherited and non-enumerable policies in policyRecipients', () => {
    for (const hostilePolicy of [makeInheritedRevokedPolicy(), makeNonEnumerableRevokedPolicy()]) {
      expect(() => policyRecipients(hostilePolicy)).toThrowError(
        expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
      );
    }
  });

  it('rejects prototype-inherited and non-enumerable revoked policies in createEconomyLedger instead of creating an active ledger', () => {
    for (const hostilePolicy of [makeInheritedRevokedPolicy(), makeNonEnumerableRevokedPolicy()]) {
      expect(() => createEconomyLedger(baseBinding, hostilePolicy)).toThrowError(
        expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
      );
    }
  });

  it('rejects prototype-inherited and non-enumerable stored policies in reconcileEconomyFee and economyTreasuryReport', () => {
    for (const hostilePolicy of [makeInheritedRevokedPolicy(), makeNonEnumerableRevokedPolicy()]) {
      const ledger = {
        binding: baseBinding,
        policy: hostilePolicy,
        receipts: [],
      } as unknown as EconomyLedger;
      expect(() => reconcileEconomyFee(ledger, baseReceipt)).toThrowError(
        expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
      );
      expect(() => economyTreasuryReport(ledger, [])).toThrowError(
        expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
      );
    }
  });

  it('rejects an own enumerable accessor before reading it at each policy boundary', () => {
    let reads = 0;
    const policy = { ...basePolicy };
    Object.defineProperty(policy, 'economy_id', {
      enumerable: true,
      get() {
        reads += 1;
        return basePolicy.economy_id;
      },
    });
    const ledger = { binding: baseBinding, policy, receipts: [] } as unknown as EconomyLedger;
    for (const read of [
      () => normalizeEconomyPolicy(policy),
      () => policyRecipients(policy),
      () => createEconomyLedger(baseBinding, policy),
      () => reconcileEconomyFee(ledger, baseReceipt),
      () => economyTreasuryReport(ledger, []),
    ]) {
      expect(read).toThrowError(
        expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
      );
    }
    expect(reads).toBe(0);
  });
});
