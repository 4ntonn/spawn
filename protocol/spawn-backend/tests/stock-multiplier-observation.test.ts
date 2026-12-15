import { describe, expect, it } from "vitest";
import {
  stockMintEvidenceSchema,
  verifiedStockIdentitySchema,
} from "../src/stock-assets/contracts";

const KEY = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const identity = {
  chain: "solana:mainnet-beta" as const,
  mint: KEY,
  issuer_id: "issuer-1",
  instrument_id: "instrument-1",
};
const profile = {
  extensions: [] as string[],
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
};
const schedule = (activeFrom: number, pendingFrom: number | null) => ({
  active: {
    value: { numerator: "1", denominator: "1" },
    effective_from_ms: activeFrom,
  },
  pending:
    pendingFrom === null
      ? null
      : {
          value: { numerator: "2", denominator: "1" },
          effective_from_ms: pendingFrom,
        },
});

function mintEvidence(multiplier: ReturnType<typeof schedule>) {
  return {
    identity,
    token_program: KEY,
    decimals: 6,
    control_profile: profile,
    multiplier,
    initialized: true,
    executable: false,
    is_native: false,
    transfers_paused: false,
    commitment: "finalized" as const,
    observed_at_ms: 1000,
    expires_at_ms: 2000,
    observed_slot: 42,
    genesis_hash: GENESIS,
    evidence_kind: "synthetic_fixture" as const,
    evidence_ref: "fixture-1",
  };
}

function verifiedIdentity(multiplier: ReturnType<typeof schedule>) {
  return {
    schema_version: 1 as const,
    registry_version: "registry-1",
    identity,
    symbol: "ACME",
    name: "Acme Corp",
    token_program: KEY,
    decimals: 6,
    control_profile: profile,
    multiplier,
    transfers_paused: false,
    terms_version: "terms-1",
    genesis_hash: GENESIS,
    evidence_kind: "synthetic_fixture" as const,
    observed_slot: 42,
    observed_at_ms: 1000,
    expires_at_ms: 2000,
    issuer_evidence_ref: "fixture-issuer",
    registry_evidence_ref: "fixture-registry",
  };
}

describe("stock multiplier schedule observation binding", () => {
  it("refuses an active point effective after the observation and a pending point already in effect", () => {
    for (const bad of [schedule(2000, null), schedule(500, 1000), schedule(500, 900)]) {
      expect(stockMintEvidenceSchema.safeParse(mintEvidence(bad)).success).toBe(false);
      expect(verifiedStockIdentitySchema.safeParse(verifiedIdentity(bad)).success).toBe(false);
    }
    for (const good of [schedule(1000, null), schedule(500, 2000)]) {
      expect(stockMintEvidenceSchema.safeParse(mintEvidence(good)).success).toBe(true);
      expect(verifiedStockIdentitySchema.safeParse(verifiedIdentity(good)).success).toBe(true);
    }
  });
});
