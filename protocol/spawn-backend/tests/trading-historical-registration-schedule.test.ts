import { describe, expect, it } from "vitest";
import {
  HISTORICAL_ARMS, HISTORICAL_FAMILY, HISTORICAL_FIXED_RISK,
  HISTORICAL_FIXED_SUCCESS, HISTORICAL_IMPLEMENTATION, HISTORICAL_STRESSES,
  historicalRegistrationSchema,
} from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const asset = (asset_id: string) => ({
  asset_id, chain: "fixture", genesis: "genesis", mint: `mint-${asset_id}`,
  account_owner: "owner", token_program: "program", decimals: 6,
  classification: "ordinary" as const, issuer_id: null,
  instrument_id: null, terms_version: null,
});
const registration = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-registration.v1" as const,
  implementation_version: HISTORICAL_IMPLEMENTATION,
  dataset_id: "dataset-1", dataset_hash: HASH, allocation_id: HASH,
  dataset_version: "trusted_fixture_dataset_v1" as const,
  normalizer_version: "trusted_fixture_normalizer_v1" as const,
  assets: [asset("base"), asset("quote")], source_manifest_hash: HASH,
  partition_record_counts: [10, 10, 10], fixed_register_hash: HASH,
  arms: HISTORICAL_ARMS, stresses: HISTORICAL_STRESSES,
  splits: [
    { partition: "train", start_ms: 0, end_ms: 100000, decisions: [0, 10000] },
    { partition: "calibration", start_ms: 102000, end_ms: 202000, decisions: [102000] },
    { partition: "final", start_ms: 204000, end_ms: 304000, decisions: [204000] },
  ],
  estimator: "fixed-trailing-arithmetic-mean.v1" as const,
  trailing_offsets_ms: [1000, 2000], mark_max_age_ms: 60000,
  max_leg_skew_ms: 1000, label_horizon_ms: 2000, purge_ms: 2000,
  embargo_ms: 2000, semantic_delay_ms: 1000, initial_quote_raw: "100000000",
  valuation_currency: "fixture-usd" as const,
  execution_rule: "explicit-depth-price-fees-and-fill-time.v1" as const,
  cost_rule: "all-attempt-data-model-operating;failed-on-refusal-no-fill;native-on-fill.v1" as const,
  fit_rule: "training-post-attempt-mean-base-weight.v1" as const,
  donor_rule: "strictly-earlier-in-split-semantic-cluster-hash.v1" as const,
  risk_day_rule: "UTC-day-first-scheduled-decision-pre-cost-equity.v1" as const,
  shuffle_seed: 1729 as const, risk: HISTORICAL_FIXED_RISK,
  success: HISTORICAL_FIXED_SUCCESS,
  inference: {
    method: "paired-block-and-whole-cluster.v1" as const, seed: 271828,
    replicates: 1999 as const, minimum_blocks: 20 as const,
    minimum_clusters: 20 as const, chronological_block_decisions: 2,
    dependence: "declared-fixture-stationary-blocks-exchangeable-clusters" as const,
    qualification: "unqualified_fixture" as const, alpha: "0.05" as const,
    quantile: "floor-p-times-n-minus-one" as const,
    centering: "resampled-mean-minus-observed-mean" as const,
    intervals: "union-of-percentile-and-basic-over-both-methods" as const,
    p_value: "one-plus-null-centered-exceedances-over-2000" as const,
    correction: "Holm-complete-family" as const, family: HISTORICAL_FAMILY,
  },
  ...overrides,
});
const splits = () => registration().splits.map(split => ({ ...split, decisions: [...split.decisions] }));

describe("historical registration schedule", () => {
  it("keeps a kernel-valid registration", () => {
    expect(historicalRegistrationSchema.safeParse(registration()).success).toBe(true);
  });

  it("refuses split, decision and embargo contradictions", () => {
    const swapped = splits();
    [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
    expect(historicalRegistrationSchema.safeParse(registration({ splits: swapped })).success).toBe(false);
    const early = splits(); early[1].decisions = [101999];
    expect(historicalRegistrationSchema.safeParse(registration({ splits: early })).success).toBe(false);
    const crowded = splits(); crowded[0].decisions = [0, 2000];
    expect(historicalRegistrationSchema.safeParse(registration({ splits: crowded })).success).toBe(false);
    const tail = splits(); tail[0].decisions = [0, 96000];
    expect(historicalRegistrationSchema.safeParse(registration({ splits: tail })).success).toBe(false);
    const embargo = splits(); embargo[1].start_ms = 101000; embargo[1].decisions = [101000];
    expect(historicalRegistrationSchema.safeParse(registration({ splits: embargo })).success).toBe(false);
  });

  it("refuses duplicated offsets, one asset twice and a foreign family", () => {
    expect(historicalRegistrationSchema.safeParse(registration({
      trailing_offsets_ms: [1000, 1000],
    })).success).toBe(false);
    expect(historicalRegistrationSchema.safeParse(registration({
      assets: [asset("base"), asset("base")],
    })).success).toBe(false);
    const value = registration();
    expect(historicalRegistrationSchema.safeParse({
      ...value,
      inference: { ...value.inference, family: [...HISTORICAL_FAMILY].reverse() },
    }).success).toBe(false);
  });
});
