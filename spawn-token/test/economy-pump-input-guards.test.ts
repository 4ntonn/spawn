import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { NATIVE_MINT } from '@solana/spl-token';
import {
  buildUnsignedEconomyPlan,
  createEconomyPolicy,
} from '../src/index.js';
import {
  distributionInstructions,
  policyRecipients,
} from '../src/economy/pump.js';
import type { EconomyBinding, EconomyChainState, EconomyPolicy } from '../src/economy/types.js';
import { MINT, WALLET } from './fixtures.js';

const PLATFORM = new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const DEFAULT_KEY = PublicKey.default.toBase58();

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

const validRecipients = [
  { address: PLATFORM, share_bps: 2000 },
  { address: WALLET, share_bps: 8000 },
] as const;

describe('economy pump input and snapshot guards', () => {
  it('rejects unsupported phases in distributionInstructions instead of silently defaulting to bonding_curve', async () => {
    await expect(
      distributionInstructions(MINT, WALLET, 'unknown_phase' as never, validRecipients),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_ECONOMY_PHASE' });
  });

  it('rejects zero/default public keys and invalid recipient allocations in distributionInstructions', async () => {
    await expect(
      distributionInstructions(DEFAULT_KEY, WALLET, 'bonding_curve', validRecipients),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_PUBLIC_KEY' });
    await expect(
      distributionInstructions(MINT, DEFAULT_KEY, 'bonding_curve', validRecipients),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_PUBLIC_KEY' });
    await expect(
      distributionInstructions(MINT, WALLET, 'bonding_curve', [
        { address: PLATFORM, share_bps: 2000 },
      ]),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'INCOMPLETE_RECIPIENT_ALLOCATION' });
    await expect(
      distributionInstructions(MINT, WALLET, 'bonding_curve', [
        { address: PLATFORM, share_bps: 5000 },
        { address: PLATFORM, share_bps: 5000 },
      ]),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'DUPLICATE_RECIPIENT' });
  });

  it('rejects non-object policy, non-array other_recipients, and non-2000 platform_share_bps in policyRecipients with LaunchError', () => {
    expect(() => policyRecipients(null as never)).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
    );
    expect(() =>
      policyRecipients({ ...basePolicy, other_recipients: null as never }),
    ).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_RECIPIENTS' }),
    );
    expect(() =>
      policyRecipients({ ...basePolicy, platform_share_bps: 1000 as never }),
    ).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_PLATFORM_SHARE' }),
    );
  });

  it('snapshots policy once in buildUnsignedEconomyPlan so a mutating getter cannot bypass policy checks', async () => {
    let reads = 0;
    const mutatingPolicy = { ...basePolicy } as EconomyPolicy;
    Object.defineProperty(mutatingPolicy, 'platform_share_bps', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 2000 : 9999;
      },
    });

    const plan = await buildUnsignedEconomyPlan(baseBinding, mutatingPolicy, baseState, {
      plan_id: 'plan_01',
      fee_payer: WALLET,
      action: 'setup_fee_sharing',
    });
    expect(plan.recipient_shares).toEqual(validRecipients);
    expect(reads).toBe(1);
  });

  it('snapshots policy once in policyRecipients so getters and live recipient objects cannot mutate after validation', () => {
    let bpsReads = 0;
    let othersReads = 0;
    const liveOther = { address: WALLET, share_bps: 8000 };
    const mutatingPolicy = { ...basePolicy } as EconomyPolicy;
    Object.defineProperty(mutatingPolicy, 'platform_share_bps', {
      enumerable: true,
      get() {
        bpsReads += 1;
        return bpsReads === 1 ? 2000 : 5000;
      },
    });
    Object.defineProperty(mutatingPolicy, 'other_recipients', {
      enumerable: true,
      get() {
        othersReads += 1;
        return othersReads === 1 ? [liveOther] : [{ address: WALLET, share_bps: 5000 }];
      },
    });

    const recipients = policyRecipients(mutatingPolicy);
    liveOther.address = PLATFORM;
    expect(recipients).toEqual(validRecipients);
    expect(bpsReads).toBe(1);
    expect(othersReads).toBe(1);
  });
});
