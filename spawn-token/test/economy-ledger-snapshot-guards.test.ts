import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import {
  createEconomyLedger,
  createEconomyPolicy,
  economyTreasuryReport,
  reconcileEconomyFee,
} from '../src/economy-policy.js';
import type {
  EconomyBinding,
  EconomyLedger,
  FinalizedFeeReceipt,
} from '../src/economy/types.js';
import { MINT, WALLET } from './fixtures.js';

const PLATFORM = new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const OTHER_MINT = new PublicKey(new Uint8Array(32).fill(19)).toBase58();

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
  allowed_actions: ['report', 'propose_fee_claim'],
  max_proposal_lamports: '100',
  max_reserved_lamports: '200',
});

function makeReceipt(overrides: Partial<FinalizedFeeReceipt> = {}): FinalizedFeeReceipt {
  return {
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
    ...overrides,
  };
}

describe('economy ledger snapshot and normalized policy guards', () => {
  it('snapshots binding once in createEconomyLedger so a mutating getter cannot store a different mint', () => {
    let reads = 0;
    const binding = { ...baseBinding } as EconomyBinding;
    Object.defineProperty(binding, 'mint_address', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? MINT : OTHER_MINT;
      },
    });

    const ledger = createEconomyLedger(binding, basePolicy);
    expect(ledger.binding.mint_address).toBe(MINT);
    expect(reads).toBe(1);
  });

  it('snapshots receipt once in reconcileEconomyFee so a mutating getter cannot persist inconsistent lamports', () => {
    const ledger = createEconomyLedger(baseBinding, basePolicy);
    let reads = 0;
    const receipt = { ...makeReceipt() } as FinalizedFeeReceipt;
    Object.defineProperty(receipt, 'platform_received_lamports', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? '20' : '999999';
      },
    });

    const updated = reconcileEconomyFee(ledger, receipt);
    expect(updated.receipts[0]!.platform_received_lamports).toBe('20');
    expect(reads).toBe(1);
  });

  it('does not treat a frozen ledger with accessor getters as an already-normalized ledger on replay', () => {
    const base = reconcileEconomyFee(createEconomyLedger(baseBinding, basePolicy), makeReceipt());
    let mintReads = 0;
    const getterBinding = { ...base.binding };
    Object.defineProperty(getterBinding, 'mint_address', {
      enumerable: true,
      configurable: false,
      get() {
        mintReads += 1;
        return mintReads <= 6 ? MINT : OTHER_MINT;
      },
    });
    const frozenWithGetter = Object.freeze({
      binding: Object.freeze(getterBinding),
      policy: base.policy,
      receipts: base.receipts,
    }) as unknown as EconomyLedger;

    const replayed = reconcileEconomyFee(frozenWithGetter, makeReceipt());
    expect(replayed).not.toBe(frozenWithGetter);
    const desc = Object.getOwnPropertyDescriptor(replayed.binding, 'mint_address');
    expect(desc && 'value' in desc).toBe(true);
    expect(replayed.binding.mint_address).toBe(MINT);
  });

  it('snapshots ledger once in economyTreasuryReport so mutating getters cannot alter reported totals after requireLedger', () => {
    const r1 = makeReceipt();
    const forged = makeReceipt({
      eligible_received_lamports: '999999',
      source_distributed_lamports: '999999',
    });
    let reads = 0;
    const mutatingLedger = {
      binding: baseBinding,
      policy: basePolicy,
    } as unknown as EconomyLedger;
    Object.defineProperty(mutatingLedger, 'receipts', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? [r1] : [forged];
      },
    });

    const report = economyTreasuryReport(mutatingLedger, []);
    expect(report.eligible_received_lamports).toBe('100');
    expect(report.platform_entitlement_lamports).toBe('20');
    expect(reads).toBe(1);
  });

  it('uses normalized stored policy defaults in economyTreasuryReport when optional fields were omitted', () => {
    const {
      fee_basis: _feeBasis,
      platform_share_bps: _shareBps,
      ...minimalStoredPolicy
    } = basePolicy;
    const reloaded = {
      binding: baseBinding,
      policy: minimalStoredPolicy,
      receipts: [makeReceipt()],
    } as unknown as EconomyLedger;

    const report = economyTreasuryReport(reloaded, []);
    expect(report.fee_basis).toBe('creator_fees_received');
    expect(report.platform_share_bps).toBe(2000);
    expect(report.eligible_received_lamports).toBe('100');
    expect(report.platform_entitlement_lamports).toBe('20');
  });

  it('maps throwing ledger getters and non-cloneable audit entries to LaunchError instead of leaking raw errors', () => {
    const ledger = createEconomyLedger(baseBinding, basePolicy);
    const throwingLedger = {
      binding: baseBinding,
      policy: basePolicy,
      get receipts() {
        throw new Error('boom');
      },
    } as unknown as EconomyLedger;
    expect(() => reconcileEconomyFee(throwingLedger, makeReceipt())).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_LEDGER' }),
    );
    expect(() => economyTreasuryReport(throwingLedger, [])).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_LEDGER' }),
    );
    expect(() =>
      economyTreasuryReport(ledger, [{ proposal: () => 'bad' } as never]),
    ).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_PROPOSAL_AUDIT' }),
    );
  });

  it('returns the validated frozen snapshot on replay even if a receipt getter mutates and freezes an unfrozen ledger', () => {
    const deepFreeze = <T>(value: T): T => {
      if (value && typeof value === 'object') {
        Object.freeze(value);
        for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
      }
      return value;
    };
    const existing = makeReceipt();
    const mutableLedger = {
      binding: { ...baseBinding },
      policy: {
        ...basePolicy,
        other_recipients: basePolicy.other_recipients.map((r) => ({ ...r })),
        allowed_actions: [...basePolicy.allowed_actions],
      },
      receipts: [{ ...existing }],
    } as EconomyLedger;

    const mutatingReceipt = { ...existing } as FinalizedFeeReceipt;
    Object.defineProperty(mutatingReceipt, 'receipt_id', {
      enumerable: true,
      get() {
        (mutableLedger.binding as { mint_address: string }).mint_address = PLATFORM;
        (mutableLedger as unknown as { receipts: FinalizedFeeReceipt[] }).receipts = [];
        deepFreeze(mutableLedger);
        return existing.receipt_id;
      },
    });

    const replayed = reconcileEconomyFee(mutableLedger, mutatingReceipt);
    expect(replayed).not.toBe(mutableLedger);
    expect(Object.isFrozen(replayed)).toBe(true);
    expect(replayed.binding.mint_address).toBe(baseBinding.mint_address);
    expect(replayed.receipts).toHaveLength(1);
    expect(replayed.receipts[0]?.receipt_id).toBe(existing.receipt_id);
  });
});
