import { describe, expect, it } from "vitest";
import { autonomousAssetSchema } from "../src/trading/autonomous-contracts";
import { assetSchema as causalAssetSchema } from "../src/trading/causal/domain";
import { historicalAttemptSchema } from "../src/trading/historical-evaluation-contracts";
import {
  reviewedStockRegistryEntrySchema,
  stockIssuerEvidenceSchema,
  verifiedStockIdentitySchema,
} from "../src/stock-assets/contracts";

const MINT = "11111111111111111111111111111112";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const HASH = `sha256:${"a".repeat(64)}`;
const DAY = 86_400_000;

describe("consolidated trading and stock-assets schema invariants", () => {
  it("refuses asset mint colliding with token_program or pump_program", () => {
    expect(
      autonomousAssetSchema.safeParse({
        asset_id: `solana:mainnet-beta:${MINT}`,
        chain: "solana:mainnet-beta",
        mint: MINT,
        token_program: MINT,
        decimals: 6,
        symbol: "TST",
        name: "Test Asset",
        kind: "token",
        issuer: null,
      }).success,
    ).toBe(false);

    expect(
      causalAssetSchema.safeParse({
        chain: "solana:mainnet-beta",
        mint: MINT,
        token_program: MINT,
        decimals: 6,
        issuer: null,
      }).success,
    ).toBe(false);

    const stockIdentity = {
      chain: "solana:mainnet-beta" as const,
      mint: MINT,
      issuer_id: "issuer-1",
      instrument_id: "inst-1",
    };
    expect(
      stockIssuerEvidenceSchema.safeParse({
        identity: stockIdentity,
        token_program: MINT,
        decimals: 8,
        terms_version: "v1",
        deployment_status: "active",
        evidence_kind: "synthetic_fixture",
        observed_at_ms: 1000,
        expires_at_ms: 2000,
        evidence_ref: "ref-1",
      }).success,
    ).toBe(false);

    const reviewedBase = {
      status: "reviewed" as const,
      identity: stockIdentity,
      version: "v1",
      token_program: TOKEN_PROGRAM,
      decimals: 8,
      control_profile: {
        extensions: [],
        mint_authority: null,
        freeze_authority: null,
        metadata_pointer_authority: null,
        metadata_address: null,
        token_metadata_update_authority: null,
        permanent_delegate: null,
        scaled_ui_amount_authority: null,
        pausable_authority: null,
        transfer_hook_authority: null,
        transfer_hook_program: null,
        confidential_transfer_authority: null,
        confidential_transfer_auto_approve_new_accounts: null,
        confidential_transfer_auditor_elgamal_pubkey: null,
        default_account_state: null,
      },
      terms_version: "terms-1",
      genesis_hash: MAINNET_GENESIS,
      pump_program: PUMP_PROGRAM,
      pump_global: MAINNET_GENESIS,
      pump_quote_control: MAINNET_GENESIS,
      max_issuer_age_ms: 60_000,
      max_chain_age_ms: 30_000,
      observed_at_ms: 1000,
      expires_at_ms: 2000,
      evidence_ref: "ref-1",
    };
    expect(reviewedStockRegistryEntrySchema.safeParse(reviewedBase).success).toBe(true);
    expect(
      reviewedStockRegistryEntrySchema.safeParse({ ...reviewedBase, pump_program: MINT }).success,
    ).toBe(false);

    expect(
      verifiedStockIdentitySchema.safeParse({
        schema_version: 1,
        registry_version: "v1",
        identity: stockIdentity,
        symbol: "SPYX",
        name: "Sample Stock",
        token_program: MINT,
        decimals: 8,
        control_profile: reviewedBase.control_profile,
        multiplier: {
          active: { value: { numerator: "1", denominator: "1" }, effective_from_ms: 500 },
          pending: null,
        },
        transfers_paused: false,
        terms_version: "terms-1",
        genesis_hash: MAINNET_GENESIS,
        evidence_kind: "synthetic_fixture",
        observed_slot: 100,
        observed_at_ms: 1000,
        expires_at_ms: 2000,
        issuer_evidence_ref: "ref-issuer",
        registry_evidence_ref: "ref-reg",
      }).success,
    ).toBe(false);
  });

  it("enforces kernel-aligned historical attempt delay and cost completeness invariants", () => {
    const baseAttempt = {
      index: 0,
      decision_id: HASH,
      decision_at_ms: DAY,
      feature_at_ms: DAY,
      donor_at_ms: null,
      fill_at_ms: null,
      score_at_ms: DAY + 2000,
      actual_delay_ms: 500,
      risk_day: 1,
      day_opening_equity: { numerator: "1000", denominator: "1" },
      day_opening_input_hash: HASH,
      outcome: "no_fill" as const,
      reason: "HISTORICAL_DEPTH_INSUFFICIENT",
      action: "target" as const,
      target_weight_bps: 5000,
      achieved_base_weight_bps: 0,
      cluster_ids: [],
      feature_hash: HASH,
      decision_input_hash: HASH,
      causal_input_hash: HASH,
      fill_input_hash: null,
      score_input_hash: HASH,
      cost_input_hash: HASH,
      input_hash: HASH,
      comparable: true,
      costs_complete: true,
      valuation_complete: true,
      net_equity: { numerator: "1000", denominator: "1" },
      period_return: { numerator: "0", denominator: "1" },
      turnover_value: { numerator: "0", denominator: "1" },
      balances: [{ asset_id: "base", raw: "0" }, { asset_id: "quote", raw: "1000" }],
      charges: [{ kind: "failed_attempt" as const, asset_id: "quote", amount_raw: "1" }],
      attempt_hash: HASH,
    };
    expect(historicalAttemptSchema.safeParse(baseAttempt).success).toBe(true);
    expect(
      historicalAttemptSchema.safeParse({
        ...baseAttempt,
        actual_delay_ms: null,
        cost_input_hash: null,
        costs_complete: false,
        charges: [],
        comparable: false,
        period_return: null,
      }).success,
    ).toBe(false);
    expect(
      historicalAttemptSchema.safeParse({ ...baseAttempt, costs_complete: false, comparable: false, period_return: null }).success,
    ).toBe(false);
    expect(
      historicalAttemptSchema.safeParse({ ...baseAttempt, feature_hash: null }).success,
    ).toBe(false);
  });
});
