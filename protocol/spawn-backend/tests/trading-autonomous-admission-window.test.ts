import { describe, expect, it } from "vitest";
import {
  autonomousAdmissionSchema,
  marketVersion,
} from "../src/trading/autonomous-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const BASE_MINT = "So11111111111111111111111111111111111111112";
const QUOTE_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const MARKET = marketVersion({
  market_id: "mkt-1",
  venue: "fixture_route",
  base_asset: {
    asset_id: `solana:mainnet-beta:${BASE_MINT}`,
    chain: "solana:mainnet-beta",
    mint: BASE_MINT,
    token_program: TOKEN_PROGRAM,
    decimals: 9,
    symbol: "SOL",
    name: "Wrapped SOL",
    kind: "token",
    issuer: null,
  },
  quote_asset: {
    asset_id: `solana:mainnet-beta:${QUOTE_MINT}`,
    chain: "solana:mainnet-beta",
    mint: QUOTE_MINT,
    token_program: TOKEN_PROGRAM,
    decimals: 6,
    symbol: "USDC",
    name: "USD Coin",
    kind: "token",
    issuer: null,
  },
});

function makeAdmission(admittedAtMs: number, expiresAtMs: number) {
  return {
    schema_version: 1 as const,
    mode: "paper" as const,
    evidence_mode: "synthetic_fixture" as const,
    admission_id: "adm-1",
    admission_hash: HASH,
    reservation_id: "res-1",
    owner_id: "owner-1",
    project_id: "proj-1",
    room_id: "room-1",
    book_id: "book-1",
    run_id: "run-1",
    run_epoch: 1,
    authorization_hash: HASH,
    strategy_hash: HASH,
    policy_version: "autonomous-risk.v1" as const,
    analysis_snapshot_hash: HASH,
    execution_snapshot_hash: HASH,
    decision_evidence_hash: HASH,
    quote_hash: HASH,
    market_pin: MARKET,
    side: "buy" as const,
    base_raw: "1000000",
    quote_gross_raw: "50000000",
    fee_quote_raw: "1000",
    asset_deltas: [
      {
        asset_id: MARKET.base_asset.asset_id,
        max_debit_raw: "0",
        min_credit_raw: "1000000",
      },
      {
        asset_id: MARKET.quote_asset.asset_id,
        max_debit_raw: "50001000",
        min_credit_raw: "0",
      },
    ],
    fee_reserves: [],
    admitted_at_ms: admittedAtMs,
    expires_at_ms: expiresAtMs,
  };
}

describe("autonomousAdmissionSchema temporal window ordering", () => {
  it("accepts admissions where expires_at_ms is greater than or equal to admitted_at_ms", () => {
    expect(
      autonomousAdmissionSchema.safeParse(
        makeAdmission(1_700_000_000_000, 1_700_000_060_000),
      ).success,
    ).toBe(true);
    expect(
      autonomousAdmissionSchema.safeParse(
        makeAdmission(1_700_000_000_000, 1_700_000_000_000),
      ).success,
    ).toBe(true);
  });

  it("rejects inverted admissions where expires_at_ms precedes admitted_at_ms", () => {
    const parsed = autonomousAdmissionSchema.safeParse(
      makeAdmission(1_700_000_060_000, 1_700_000_000_000),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["expires_at_ms"],
            message: "expires_at_ms must not precede admitted_at_ms",
          }),
        ]),
      );
    }
  });
});
