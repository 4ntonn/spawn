import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import {
  createEconomyPolicy,
  evaluateEconomyProposal,
  recordEconomyProposal,
  registerEconomy,
} from '../src/economy/policy.js';
import { LaunchError } from '../src/metadata.js';
import type {
  EconomyBinding,
  EconomyProposal,
  EvaluatedEconomyProposal,
} from '../src/economy/types.js';
import type { VerifiedReceipt } from '../src/types.js';

const MINT = Keypair.generate().publicKey.toBase58();
const WALLET = Keypair.generate().publicKey.toBase58();
const PUMP = Keypair.generate().publicKey.toBase58();
const TOKEN_PROG = Keypair.generate().publicKey.toBase58();
const CURVE = Keypair.generate().publicKey.toBase58();

const binding: EconomyBinding = {
  economy_id: 'economy_01',
  agent_id: 'agent_01',
  owner_id: 'owner_01',
  launch_intent_id: 'launch_01',
  network: 'devnet',
  genesis_hash: 'fixture_genesis',
  mint_address: MINT,
  creator_public_key: WALLET,
  launch_signature: 'fixture-launch',
  launch_slot: 42,
};

const policy = createEconomyPolicy({
  economy_id: binding.economy_id,
  owner_id: binding.owner_id,
  version: 1,
  fee_basis: 'creator_fees_received',
  basis_confirmed: true,
  approval_status: 'owner_approved',
  platform_recipient: null,
  other_recipients: [],
  allowed_actions: ['report', 'propose_treasury_spend'],
  max_proposal_lamports: '100',
  max_reserved_lamports: '100',
});

const proposal: EconomyProposal = {
  proposal_id: 'prop_01',
  agent_id: binding.agent_id,
  owner_id: binding.owner_id,
  economy_id: binding.economy_id,
  policy_version: 1,
  action: 'propose_treasury_spend',
  requested_lamports: '10',
  reason: 'Spend proposal',
};

const validItem: EvaluatedEconomyProposal = evaluateEconomyProposal(binding, policy, proposal, []);

const receipt: VerifiedReceipt = {
  intent_id: 'launch_01',
  parameters_hash: 'sha256:' + 'a'.repeat(64),
  message_hash: 'sha256:' + 'b'.repeat(64),
  transaction_signature: 'fixture-launch',
  network: 'devnet',
  genesis_hash: 'fixture_genesis',
  slot: 42,
  verified_at: '2026-12-01T00:00:00.000Z',
  wallet_public_key: WALLET,
  creator_public_key: WALLET,
  mint_address: MINT,
  metadata_uri: 'https://example.com/meta.json',
  metadata_hash: 'sha256:' + 'c'.repeat(64),
  pump_program: PUMP,
  token_program: TOKEN_PROG,
  decimals: 6,
  bonding_curve_address: CURVE,
  status: 'finalized',
};

describe('economy policy stored audit and registry guards', () => {
  it('fails closed with LaunchError INVALID_PROPOSAL_AUDIT on malformed or sparse audit entries in recordEconomyProposal and evaluateEconomyProposal', () => {
    const sparse = new Array<EvaluatedEconomyProposal>(1);
    const badLedgers: unknown[] = [
      [null],
      [{}],
      [{ status: 'eligible_human_review', reason: 'HUMAN_REVIEW_REQUIRED', can_sign: false, can_execute: false, proposal: null }],
      [{ ...validItem, can_sign: true }],
      sparse,
    ];
    for (const ledger of badLedgers) {
      expect(() =>
        recordEconomyProposal(ledger as readonly EvaluatedEconomyProposal[], validItem),
      ).toThrowError(LaunchError);
      expect(() =>
        recordEconomyProposal(ledger as readonly EvaluatedEconomyProposal[], validItem),
      ).toThrow('INVALID_PROPOSAL_AUDIT');
    }

    expect(() =>
      evaluateEconomyProposal(binding, policy, proposal, sparse),
    ).toThrow('INVALID_PROPOSAL_AUDIT');
  });

  it('rejects eligible_human_review items with unknown action or spend-requesting report while keeping blocked unknown actions recordable', () => {
    const forgedAction: EvaluatedEconomyProposal = {
      ...validItem,
      proposal: { ...proposal, action: 'transfer_all' as unknown as EconomyProposal['action'] },
    };
    expect(() => recordEconomyProposal([], forgedAction)).toThrow('INVALID_EVALUATED_PROPOSAL');

    const spendReport: EvaluatedEconomyProposal = {
      ...validItem,
      proposal: { ...proposal, action: 'report', requested_lamports: '5' },
    };
    expect(() => recordEconomyProposal([], spendReport)).toThrow('INVALID_EVALUATED_PROPOSAL');

    const blockedUnknown: EvaluatedEconomyProposal = {
      proposal: { ...proposal, action: 'transfer_all' as unknown as EconomyProposal['action'] },
      status: 'blocked',
      reason: 'ACTION_NOT_PERMITTED',
      can_sign: false,
      can_execute: false,
    };
    expect(recordEconomyProposal([], blockedUnknown)).toHaveLength(1);
  });

  it('fails closed with LaunchError INVALID_ECONOMY_LIST on malformed or sparse existing entries in registerEconomy', () => {
    const assoc = {
      economy_id: 'economy_01',
      agent_id: 'agent_01',
      owner_id: 'owner_01',
      launch_intent_id: 'launch_01',
    };
    const sparse = new Array<EconomyBinding>(1);
    for (const badExisting of [[null], [42], [{}], sparse]) {
      expect(() =>
        registerEconomy(badExisting as readonly EconomyBinding[], assoc, receipt),
      ).toThrowError(LaunchError);
      expect(() =>
        registerEconomy(badExisting as readonly EconomyBinding[], assoc, receipt),
      ).toThrow('INVALID_ECONOMY_LIST');
    }
  });

  it('refuses a non-cloneable policy input with a LaunchError, not a DataCloneError', () => {
    const badInput = {
      economy_id: binding.economy_id,
      owner_id: binding.owner_id,
      version: 1,
      other_recipients: [{ address: WALLET, share_bps: 8000, sneaky: () => {} }],
    };
    let caught: unknown;
    try {
      createEconomyPolicy(badInput as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe('INVALID_ECONOMY_POLICY');
  });

  it.each([
    ['a function', () => {}],
    ['a symbol', Symbol('agent')],
    ['a WeakMap', new WeakMap()],
  ] as const)('refuses a proposal whose agent_id is %s with a LaunchError, not a DataCloneError', (_label, badAgentId) => {
    const badProposal = { ...proposal, agent_id: badAgentId } as unknown as EconomyProposal;
    let caught: unknown;
    try {
      evaluateEconomyProposal(binding, policy, badProposal, []);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe('UNKNOWN_PROPOSAL_FIELD');
  });

  it('still returns a blocked verdict for a cloneable identity mismatch', () => {
    const result = evaluateEconomyProposal(binding, policy, { ...proposal, owner_id: 12345 as unknown as string }, []);
    expect(result.status).toBe('blocked');
    expect(result.reason).toBe('PROPOSAL_IDENTITY_MISMATCH');
    expect(result.proposal.owner_id).toBe(12345);
  });

  it('returns a blocked verdict when the mismatched identity value is cyclic or shared', () => {
    // structuredClone preserves cycles and shared references, so a cyclic
    // agent_id reaches the deep-freeze of the blocked verdict; freezing
    // must visit each object once (as isDeeplyFrozen does) instead of
    // recursing until the stack overflows, and a doubling shared-object
    // DAG must not be re-walked per reference.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cyclicResult = evaluateEconomyProposal(
      binding, policy, { ...proposal, agent_id: cyclic as unknown as string }, [],
    );
    expect(cyclicResult.status).toBe('blocked');
    expect(cyclicResult.reason).toBe('PROPOSAL_IDENTITY_MISMATCH');
    expect(Object.isFrozen(cyclicResult.proposal.agent_id)).toBe(true);

    let shared: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 30; i++) shared = { left: shared, right: shared };
    const sharedResult = evaluateEconomyProposal(
      binding, policy, { ...proposal, agent_id: shared as unknown as string }, [],
    );
    expect(sharedResult.status).toBe('blocked');
    expect(sharedResult.reason).toBe('PROPOSAL_IDENTITY_MISMATCH');
  });
});
