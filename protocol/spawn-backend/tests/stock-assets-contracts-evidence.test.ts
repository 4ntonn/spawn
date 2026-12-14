import { describe, expect, it } from "vitest";
import {
  stockControlProfileProblem,
  stockCandidateSchema,
  stockPumpEvidenceSchema,
  stockUnderlyingReferencePriceSchema,
} from "../src/stock-assets/contracts";

const KEY = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const OTHER_KEY = "11111111111111111111111111111112";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

function pumpEvidence(overrides: Record<string, unknown> = {}) {
  return {
    identity: {
      chain: "solana:mainnet-beta",
      mint: KEY,
      issuer_id: "issuer-1",
      instrument_id: "instrument-1",
    },
    source: "global",
    admission_account: KEY,
    account_owner: KEY,
    quote_control: null,
    initial_virtual_quote_reserves: "1000",
    admitted: true,
    create_v2_enabled: true,
    creator_fee_enabled: false,
    commitment: "finalized",
    observed_at_ms: 1000,
    expires_at_ms: 2000,
    observed_slot: 42,
    genesis_hash: MAINNET_GENESIS,
    evidence_kind: "synthetic_fixture",
    evidence_ref: "fixture-1",
    ...overrides,
  };
}

describe("stock pump evidence contract", () => {
  it("accepts coherent global and quote-control evidence", () => {
    expect(stockPumpEvidenceSchema.parse(pumpEvidence()).source).toBe("global");
    expect(
      stockPumpEvidenceSchema.parse(
        pumpEvidence({ source: "quote_control", quote_control: KEY }),
      ).source,
    ).toBe("quote_control");
  });

  it("rejects quote_control values that contradict the admission source", () => {
    // The snapshot's pump admission schema already states this rule:
    // global admission has no quote control, and quote-control admission
    // names the admission account itself. Evidence must not accept the
    // contradictory shapes that admission would refuse.
    expect(
      stockPumpEvidenceSchema.safeParse(pumpEvidence({ quote_control: KEY }))
        .success,
    ).toBe(false);
    expect(
      stockPumpEvidenceSchema.safeParse(
        pumpEvidence({ source: "quote_control", quote_control: null }),
      ).success,
    ).toBe(false);
    expect(
      stockPumpEvidenceSchema.safeParse(
        pumpEvidence({ source: "quote_control", quote_control: OTHER_KEY }),
      ).success,
    ).toBe(false);
  });

  it("rejects genesis hashes that are not canonical nonzero 32-byte hashes", () => {
    for (const genesis_hash of [
      "1".repeat(32), // 32 zero bytes
      "z".repeat(44), // decodes to 33 bytes
      "2".repeat(32), // decodes to 23 bytes
    ]) {
      expect(
        stockPumpEvidenceSchema.safeParse(pumpEvidence({ genesis_hash }))
          .success,
      ).toBe(false);
    }
    expect(
      stockPumpEvidenceSchema.safeParse(pumpEvidence()).success,
    ).toBe(true);
  });
});

describe("stock underlying reference price contract", () => {
  const referencePrice = (coefficient: string) => ({
    kind: "underlying_reference",
    identity: {
      chain: "solana:mainnet-beta",
      mint: KEY,
      issuer_id: "issuer-1",
      instrument_id: "instrument-1",
    },
    currency: "USD",
    price: { coefficient, scale: 2 },
    observed_at_ms: 1000,
    expires_at_ms: 2000,
    evidence_ref: "fixture-1",
  });

  it("rejects a zero reference price and accepts a positive one", () => {
    expect(
      stockUnderlyingReferencePriceSchema.safeParse(referencePrice("0"))
        .success,
    ).toBe(false);
    expect(
      stockUnderlyingReferencePriceSchema.safeParse(referencePrice("1"))
        .success,
    ).toBe(true);
  });
});

describe("stock visible text contract", () => {
  const candidate = (overrides: Record<string, unknown> = {}) => ({
    identity: {
      chain: "solana:mainnet-beta",
      mint: KEY,
      issuer_id: "issuer-1",
      instrument_id: "instrument-1",
    },
    symbol: "ACME",
    name: "Acme Corp",
    admission: "disabled",
    reason: "CURRENT_EVIDENCE_REQUIRED",
    ...overrides,
  });

  it("rejects blank-rendering evidence refs, symbols and names", () => {
    for (const blank of ["   ", "\u2800", "\u200b", "\u00a0"]) {
      expect(
        stockPumpEvidenceSchema.safeParse(pumpEvidence({ evidence_ref: blank }))
          .success,
      ).toBe(false);
      expect(stockCandidateSchema.safeParse(candidate({ symbol: blank })).success).toBe(false);
      expect(stockCandidateSchema.safeParse(candidate({ name: blank })).success).toBe(false);
    }
    expect(stockCandidateSchema.safeParse(candidate()).success).toBe(true);
  });
  it("rejects embedded bidi, control and lone-surrogate characters", () => {
    // The blank-rendering strip only proves some visible text remains, so
    // spoofing characters inside visible text used to pass: a bidi
    // override reorders the rendered symbol, a control/newline corrupts
    // the single-line listing, and a lone surrogate is not blank-rendering
    // at all, so it passed even alone and would encode as U+FFFD.
    for (const spoofed of [
      "SPY\u202Ex",
      "Acme\u2066Corp\u2069",
      "fixture\u0007-1",
      "Acme\nCorp",
      "Acme\u2028Corp",
      "Acme\u2029Corp",
      "SPY\uD800x",
      "\uD800",
      "\uDC00",
    ]) {
      expect(
        stockPumpEvidenceSchema.safeParse(pumpEvidence({ evidence_ref: spoofed }))
          .success,
      ).toBe(false);
      expect(stockCandidateSchema.safeParse(candidate({ symbol: spoofed })).success).toBe(false);
      expect(stockCandidateSchema.safeParse(candidate({ name: spoofed })).success).toBe(false);
    }
    // Legitimate shaping inside visible text keeps working.
    expect(
      stockCandidateSchema.safeParse(candidate({ name: "Acme\u200cCorp" })).success,
    ).toBe(true);
    expect(stockCandidateSchema.safeParse(candidate()).success).toBe(true);
  });
});

describe("stock control profile permanent delegate", () => {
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

  it("refuses a PermanentDelegate extension that names no delegate", () => {
    expect(
      stockControlProfileProblem({
        ...profile,
        extensions: ["PermanentDelegate"],
      }),
    ).toBe("STOCK_PERMANENT_DELEGATE_UNAVAILABLE");
    expect(
      stockControlProfileProblem({
        ...profile,
        extensions: ["PermanentDelegate"],
        permanent_delegate: KEY,
      }),
    ).toBeNull();
    expect(stockControlProfileProblem(profile)).toBeNull();
  });
});
