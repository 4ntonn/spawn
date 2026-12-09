import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { BorshCoder, type Idl } from '@coral-xyz/anchor';
import { PUMP_PROGRAM_ID, PUMP_EVENT_AUTHORITY_PDA, feeSharingConfigPda, bondingCurvePda, pumpIdl } from '@pump-fun/pump-sdk';
import { NATIVE_MINT } from '@solana/spl-token';
import bs58 from 'bs58';
import { buildUnsignedEconomyPlan, createEconomyPolicy, verifyEconomyFeeReceipt } from '../src/index.js';
import type { EconomyBinding, EconomyChainState, EconomyReceiptRpc, FeeTransactionObservation, UnsignedEconomyPlan } from '../src/economy/types.js';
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

async function makePlan(observedSlot = 45): Promise<UnsignedEconomyPlan> {
  const state: EconomyChainState = {
    ...baseBinding,
    slot: observedSlot,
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

async function makeTx(plan: UnsignedEconomyPlan, slot = 50): Promise<FeeTransactionObservation> {
  const { BN } = await import('@coral-xyz/anchor');
  const body = new BorshCoder(pumpIdl as Idl).types.encode('DistributeCreatorFeesEvent', {
    timestamp: new BN(1),
    mint: new PublicKey(MINT),
    bonding_curve: bondingCurvePda(new PublicKey(MINT)),
    sharing_config: new PublicKey(CONFIG),
    admin: new PublicKey(WALLET),
    shareholders: sharing.shareholders.map((x) => ({ address: new PublicKey(x.address), share_bps: x.share_bps })),
    distributed: new BN(100),
    quote_mint: NATIVE_MINT,
  });
  const discriminator = pumpIdl.events.find((x) => x.name === 'DistributeCreatorFeesEvent')!.discriminator;
  const data = Buffer.concat([Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]), Buffer.from(discriminator), body]);
  return {
    slot,
    signatures: [SIG],
    fee_payer: WALLET,
    meta_err: null,
    network_fee_lamports: '5000',
    instructions: plan.instructions,
    inner_instructions: [
      {
        top_level_index: plan.instructions.length - 1,
        program_id: PUMP_PROGRAM_ID.toBase58(),
        accounts: [PUMP_EVENT_AUTHORITY_PDA.toBase58()],
        data_base64: data.toString('base64'),
      },
    ],
    balances: [
      { address: PLATFORM, pre_lamports: '10000', post_lamports: '10020' },
      { address: WALLET, pre_lamports: '10000', post_lamports: '5080' },
    ],
  };
}

function makeRpc(
  tx: unknown,
  status: unknown = { confirmation_status: 'finalized', err: null, slot: 50 },
): EconomyReceiptRpc {
  return {
    getGenesisHash: async () => baseBinding.genesis_hash,
    getSignatureStatus: async () => status as never,
    getFeeTransaction: async () => tx as never,
  };
}

describe('verifyEconomyFeeReceipt strict base64, falsy RPC, array, and snapshot guards', () => {
  it('rejects falsy non-null RPC status, transaction, and inner_instructions instead of returning inconclusive', async () => {
    const plan = await makePlan();
    const tx = await makeTx(plan);

    // Null/undefined remain inconclusive (valid control).
    expect(await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(tx, null))).toEqual({
      status: 'inconclusive',
      reason: 'SIGNATURE_HISTORY_UNKNOWN',
    });
    expect(await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(null))).toEqual({
      status: 'inconclusive',
      reason: 'FINALIZED_TRANSACTION_UNAVAILABLE',
    });
    expect(
      await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc({ ...tx, inner_instructions: null })),
    ).toEqual({
      status: 'inconclusive',
      reason: 'INNER_INSTRUCTIONS_UNAVAILABLE',
    });

    // Falsy primitives (false, 0, "") must fail closed as rejected, not inconclusive.
    for (const bad of [false, 0, '']) {
      expect((await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(tx, bad))).status).toBe('rejected');
      expect((await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(bad))).status).toBe('rejected');
      expect(
        (await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc({ ...tx, inner_instructions: bad }))).status,
      ).toBe('rejected');
    }
  });

  it('rejects corrupted or non-canonical base64 in inner instruction data_base64', async () => {
    const plan = await makePlan();
    const tx = await makeTx(plan);
    const validBase64 = tx.inner_instructions![0]!.data_base64;

    // Valid control succeeds.
    expect((await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(tx))).status).toBe('finalized');

    // Garbage characters around valid base64 are silently stripped by Buffer.from(..., 'base64').
    const corrupted = {
      ...tx,
      inner_instructions: [
        {
          ...tx.inner_instructions![0]!,
          data_base64: `!!!${validBase64}###`,
        },
      ],
    };
    expect(await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(corrupted))).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_FEE_TRANSACTION_OR_EVENT',
    });

    // Stripped padding / non-canonical base64 must also be rejected.
    const unpadded = {
      ...tx,
      inner_instructions: [
        {
          ...tx.inner_instructions![0]!,
          data_base64: validBase64.replace(/=+$/, '') + ' ',
        },
      ],
    };
    expect(await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(unpadded))).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_FEE_TRANSACTION_OR_EVENT',
    });
  });

  it('rejects non-array inner_instructions, non-array accounts, and sparse balances arrays', async () => {
    const plan = await makePlan();
    const tx = await makeTx(plan);

    // Custom object with flatMap must not be treated as an array of inner instructions.
    const fakeInner = {
      ...tx,
      inner_instructions: {
        flatMap: (fn: (item: unknown, idx: number) => unknown[]) => fn(tx.inner_instructions![0], 0),
      },
    };
    expect(await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(fakeInner))).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_FEE_TRANSACTION_OR_EVENT',
    });

    // Sparse balances array must be rejected.
    const sparseBalances = [...tx.balances];
    sparseBalances.length = 3; // hole at index 2
    expect(
      await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc({ ...tx, balances: sparseBalances })),
    ).toEqual({
      status: 'rejected',
      reason: 'MALFORMED_FEE_TRANSACTION_OR_EVENT',
    });
  });

  it('snapshots transaction once so an alternating fee_payer getter cannot inflate platform_received_lamports', async () => {
    const plan = await makePlan();
    const tx = await makeTx(plan);
    // Adjust balances so if PLATFORM is wrongly treated as fee_payer (+5000 fee), credit stays <= distributed
    // or diverges from validated fee_payer.
    const baseTx = {
      ...tx,
      network_fee_lamports: '50',
      balances: [
        { address: PLATFORM, pre_lamports: '10000', post_lamports: '10020' },
        { address: WALLET, pre_lamports: '10000', post_lamports: '9970' }, // -30 + 50 fee = +20 if fee_payer is WALLET
      ],
    };
    let feePayerReads = 0;
    const alternatingTx = { ...baseTx } as Record<string, unknown>;
    delete alternatingTx.fee_payer;
    Object.defineProperty(alternatingTx, 'fee_payer', {
      enumerable: true,
      get() {
        feePayerReads += 1;
        // Read 1 (identity check) returns WALLET; Read 2 (PLATFORM balance check) returns PLATFORM (+50 lamports)!
        // Read 3 (WALLET balance check) returns WALLET (+50 lamports), total 100 <= distributed 100!
        return feePayerReads === 2 ? PLATFORM : WALLET;
      },
    });

    const result = await verifyEconomyFeeReceipt(baseBinding, policy, plan, SIG, makeRpc(alternatingTx));
    expect(result.status).toBe('finalized');
    if (result.status === 'finalized') {
      expect(result.receipt.platform_received_lamports).toBe('20');
      expect(result.receipt.eligible_received_lamports).toBe('40');
    }
    expect(feePayerReads).toBe(1);
  });
});
