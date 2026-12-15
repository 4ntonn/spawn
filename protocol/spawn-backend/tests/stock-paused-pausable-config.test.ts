import { describe, expect, it } from "vitest";
import {
  stockMintEvidenceSchema,
  verifiedStockIdentitySchema,
} from "../src/stock-assets/contracts";

const KEY = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const identity = {
  chain: "solana:mainnet-beta",
  mint: KEY,
  issuer_id: "issuer-1",
  instrument_id: "instrument-1",
};
const profile = (extensions: string[]) => ({
  extensions,
  mint_authority: null,
  freeze_authority: null,
  metadata_pointer_authority: null,
  metadata_address: null,
  token_metadata_update_authority: null,
  permanent_delegate: null,
  scaled_ui_amount_authority: null,
  pausable_authority: extensions.includes("PausableConfig") ? KEY : null,
  transfer_hook_authority: null,
  transfer_hook_program: null,
  confidential_transfer_authority: null,
  confidential_transfer_auto_approve_new_accounts: null,
  confidential_transfer_auditor_elgamal_pubkey: null,
  default_account_state: null,
});
const multiplier = {
  active: { value: { numerator: "1", denominator: "1" }, effective_from_ms: 0 },
  pending: null,
};
const mintEvidence = (paused: boolean, extensions: string[]) => ({
  identity,
  token_program: KEY,
  decimals: 6,
  control_profile: profile(extensions),
  multiplier,
  initialized: true,
  executable: false,
  is_native: false,
  transfers_paused: paused,
  commitment: "finalized",
  observed_at_ms: 1000,
  expires_at_ms: 2000,
  observed_slot: 42,
  genesis_hash: GENESIS,
  evidence_kind: "synthetic_fixture",
  evidence_ref: "fixture-1",
});
const verified = (paused: boolean, extensions: string[]) => ({
  schema_version: 1,
  registry_version: "v1",
  identity,
  symbol: "ACME",
  name: "Acme Corp",
  token_program: KEY,
  decimals: 6,
  control_profile: profile(extensions),
  multiplier,
  transfers_paused: paused,
  terms_version: "v1",
  genesis_hash: GENESIS,
  evidence_kind: "synthetic_fixture",
  observed_slot: 42,
  observed_at_ms: 1000,
  expires_at_ms: 2000,
  issuer_evidence_ref: "fixture-1",
  registry_evidence_ref: "fixture-2",
});

describe("stock paused transfers", () => {
  it("requires the PausableConfig extension that holds the paused state", () => {
    expect(stockMintEvidenceSchema.safeParse(mintEvidence(true, [])).success).toBe(false);
    expect(verifiedStockIdentitySchema.safeParse(verified(true, [])).success).toBe(false);
    expect(stockMintEvidenceSchema.safeParse(mintEvidence(true, ["PausableConfig"])).success).toBe(true);
    expect(verifiedStockIdentitySchema.safeParse(verified(true, ["PausableConfig"])).success).toBe(true);
    expect(stockMintEvidenceSchema.safeParse(mintEvidence(false, [])).success).toBe(true);
    expect(verifiedStockIdentitySchema.safeParse(verified(false, [])).success).toBe(true);
  });
});
