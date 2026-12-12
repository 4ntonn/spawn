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
  EconomyAssociationInput,
  EconomyBinding,
  EconomyPolicyInput,
  EconomyProposal,
  EvaluatedEconomyProposal,
} from '../src/economy/types.js';
import type { VerifiedReceipt } from '../src/types.js';

const MINT = Keypair.generate().publicKey.toBase58();
const WALLET = Keypair.generate().publicKey.toBase58();
const PUMP = Keypair.generate().publicKey.toBase58();
const TOKEN_PROG = Keypair.generate().publicKey.toBase58();
const CURVE = Keypair.generate().publicKey.toBase58();

const baseAssociation: EconomyAssociationInput = {
  economy_id: 'economy_01',
  agent_id: 'agent_01',
  owner_id: 'owner_01',
  launch_intent_id: 'launch_01',
};

const baseReceipt: VerifiedReceipt = {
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

const baseBinding: EconomyBinding = registerEconomy([], baseAssociation, baseReceipt);

const basePolicyInput: EconomyPolicyInput = {
  economy_id: baseBinding.economy_id,
  owner_id: baseBinding.owner_id,
  version: 1,
  fee_basis: 'creator_fees_received',
  basis_confirmed: true,
  approval_status: 'owner_approved',
  platform_recipient: null,
  other_recipients: [],
  allowed_actions: ['report', 'propose_treasury_spend'],
  max_proposal_lamports: '100',
  max_reserved_lamports: '100',
};

const basePolicy = createEconomyPolicy(basePolicyInput);

const baseProposal: EconomyProposal = {
  proposal_id: 'prop_01',
  agent_id: baseBinding.agent_id,
  owner_id: baseBinding.owner_id,
  economy_id: baseBinding.economy_id,
  policy_version: 1,
  action: 'propose_treasury_spend',
  requested_lamports: '10',
  reason: 'Spend proposal',
};

const baseEvaluated = evaluateEconomyProposal(baseBinding, basePolicy, baseProposal, []);

describe('economy policy pre-validation snapshot and own-data guards', () => {
  it('rejects prototype-inherited and non-enumerable policy fields (including revoked: true) instead of stripping or defaulting them open', () => {
    const inheritedPolicy = Object.create(basePolicyInput) as EconomyPolicyInput;
    expect(() => createEconomyPolicy(inheritedPolicy)).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
    );

    const { revoked: _omit, ...withoutRevoked } = basePolicyInput;
    const inheritedRevoked = Object.assign(
      Object.create({ revoked: true }),
      withoutRevoked,
    ) as EconomyPolicyInput;
    expect(() => createEconomyPolicy(inheritedRevoked)).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
    );
    expect(() =>
      evaluateEconomyProposal(baseBinding, inheritedRevoked as unknown as typeof basePolicy, baseProposal, []),
    ).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
    );

    const nonEnumerableRevoked = { ...withoutRevoked } as EconomyPolicyInput;
    Object.defineProperty(nonEnumerableRevoked, 'revoked', { value: true, enumerable: false });
    expect(() => createEconomyPolicy(nonEnumerableRevoked)).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
    );
    expect(() =>
      evaluateEconomyProposal(baseBinding, nonEnumerableRevoked as unknown as typeof basePolicy, baseProposal, []),
    ).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_POLICY' }),
    );
  });

  it('rejects prototype-inherited association inputs in registerEconomy instead of stripping identity fields', () => {
    const inheritedAssoc = Object.create(baseAssociation) as EconomyAssociationInput;
    expect(() => registerEconomy([], inheritedAssoc, baseReceipt)).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_ECONOMY_ID' }),
    );
  });

  it('rejects prototype-inherited proposals in evaluateEconomyProposal instead of returning an eligible empty object', () => {
    const inheritedProposal = Object.create(baseProposal) as EconomyProposal;
    expect(() => evaluateEconomyProposal(baseBinding, basePolicy, inheritedProposal, [])).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_PROPOSAL_ID' }),
    );
  });

  it('snapshots proposal once in evaluateEconomyProposal so a mutating requested_lamports getter cannot bypass spend caps', () => {
    let reads = 0;
    const hostileProposal = { ...baseProposal } as EconomyProposal;
    Object.defineProperty(hostileProposal, 'requested_lamports', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? '10' : '999999999999';
      },
    });

    const evaluated = evaluateEconomyProposal(baseBinding, basePolicy, hostileProposal, []);
    expect(reads).toBe(1);
    expect(evaluated.status).toBe('eligible_human_review');
    expect(evaluated.proposal.requested_lamports).toBe('10');
  });

  it('snapshots audit once in evaluateEconomyProposal so a mutating stored reservation getter cannot bypass reserved caps', () => {
    let reads = 0;
    const storedProposal = { ...baseProposal, proposal_id: 'prop_existing' } as EconomyProposal;
    Object.defineProperty(storedProposal, 'requested_lamports', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? '95' : '0';
      },
    });
    const mutatingAudit: EvaluatedEconomyProposal[] = [
      { ...baseEvaluated, proposal: storedProposal },
    ];

    const evaluated = evaluateEconomyProposal(
      baseBinding,
      basePolicy,
      { ...baseProposal, proposal_id: 'prop_next', requested_lamports: '10' },
      mutatingAudit,
    );
    expect(reads).toBe(1);
    expect(evaluated.status).toBe('blocked');
    expect(evaluated.reason).toBe('RESERVED_BUDGET_EXCEEDED');
  });

  it('rejects prototype-inherited items and maps non-cloneable or mutating getters to LaunchError in recordEconomyProposal', () => {
    const inheritedItem = Object.create(baseEvaluated) as EvaluatedEconomyProposal;
    expect(() => recordEconomyProposal([], inheritedItem)).toThrowError(
      expect.objectContaining({ name: 'LaunchError', code: 'INVALID_EVALUATED_PROPOSAL' }),
    );

    const nonCloneableItem = { ...baseEvaluated, reason: (() => {}) as unknown as string };
    expect(() => recordEconomyProposal([], nonCloneableItem)).toThrowError(LaunchError);
    expect(() => recordEconomyProposal([], nonCloneableItem)).toThrow('INVALID_EVALUATED_PROPOSAL');

    let reasonReads = 0;
    const mutatingItem = { ...baseEvaluated } as EvaluatedEconomyProposal;
    Object.defineProperty(mutatingItem, 'reason', {
      enumerable: true,
      get() {
        reasonReads += 1;
        return reasonReads === 1 ? 'HUMAN_REVIEW_REQUIRED' : (() => {}) as unknown as string;
      },
    });
    const recorded = recordEconomyProposal([], mutatingItem);
    expect(reasonReads).toBe(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.reason).toBe('HUMAN_REVIEW_REQUIRED');
  });
});
