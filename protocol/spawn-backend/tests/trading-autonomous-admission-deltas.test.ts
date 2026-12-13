import { describe, expect, it } from "vitest";
import {
  autonomousAdmissionSchema,
  marketVersion,
} from "../src/trading/autonomous-contracts";

const hash = "sha256:" + "b".repeat(64);
const program = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const asset = (mint: string, symbol: string) => ({
  asset_id: `solana:mainnet-beta:${mint}`,
  chain: "solana:mainnet-beta" as const,
  mint,
  token_program: program,
  decimals: 8,
  symbol,
  name: `${symbol} fixture`,
  kind: "token" as const,
  issuer: null,
});
const base = asset("XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W", "SPYx");
const quote = asset("Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh", "NVDAx");
const market = marketVersion({
  market_id: "market-1",
  venue: "fixture_route",
  base_asset: base,
  quote_asset: quote,
});
const admission = () => ({
  schema_version: 1 as const,
  mode: "paper" as const,
  evidence_mode: "synthetic_fixture" as const,
  admission_id: "admission-1",
  admission_hash: hash,
  reservation_id: "reservation-1",
  owner_id: "owner",
  project_id: "project",
  room_id: "room",
  book_id: "book",
  run_id: "run",
  run_epoch: 1,
  authorization_hash: hash,
  strategy_hash: hash,
  policy_version: "autonomous-risk.v1" as const,
  analysis_snapshot_hash: hash,
  execution_snapshot_hash: hash,
  decision_evidence_hash: null,
  quote_hash: hash,
  market_pin: market,
  side: "buy" as const,
  base_raw: "10",
  quote_gross_raw: "20",
  fee_quote_raw: "1",
  asset_deltas: [
    { asset_id: base.asset_id, max_debit_raw: "0", min_credit_raw: "10" },
    { asset_id: quote.asset_id, max_debit_raw: "21", min_credit_raw: "0" },
  ],
  fee_reserves: [{ asset_id: quote.asset_id, raw_units: "1" }],
  admitted_at_ms: 1000,
  expires_at_ms: 2000,
});

describe("autonomous admission asset deltas", () => {
  it("accepts deltas naming the pinned market's base and quote once each", () => {
    expect(autonomousAdmissionSchema.safeParse(admission()).success).toBe(true);
  });

  it("rejects the same asset twice, leaving the other leg unconstrained", () => {
    const value = admission();
    value.asset_deltas[1] = { ...value.asset_deltas[0] };
    expect(autonomousAdmissionSchema.safeParse(value).success).toBe(false);
  });

  it("rejects a delta for an asset outside the pinned market", () => {
    const value = admission();
    value.asset_deltas[1] = { ...value.asset_deltas[1], asset_id: "foreign-asset" };
    expect(autonomousAdmissionSchema.safeParse(value).success).toBe(false);
  });

  it("rejects a fee reserve for an asset outside the pinned market", () => {
    const value = admission();
    value.fee_reserves = [{ asset_id: "foreign-asset", raw_units: "1" }];
    expect(autonomousAdmissionSchema.safeParse(value).success).toBe(false);
  });

  it("rejects duplicate fee reserves for one asset", () => {
    const value = admission();
    value.fee_reserves = [
      { asset_id: quote.asset_id, raw_units: "1" },
      { asset_id: quote.asset_id, raw_units: "2" },
    ];
    expect(autonomousAdmissionSchema.safeParse(value).success).toBe(false);
  });

  it("rejects an admission that expires before it is admitted", () => {
    const value = admission();
    value.expires_at_ms = value.admitted_at_ms - 1;
    expect(autonomousAdmissionSchema.safeParse(value).success).toBe(false);
  });
});
