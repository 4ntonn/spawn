/** Autonomous paper v2. Asset/market metadata and synthetic observations never prove live admission. */
import { z } from "zod";
import { hash } from "../common";
import {
  stockPublicKeySchema,
  stockRawAmountSchema,
  positiveRatioSchema,
  type ExactRatio,
} from "../stock-assets/contracts";

export const autonomousId = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
export const autonomousHash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const autonomousTime = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
export const autonomousRaw = stockRawAmountSchema;
// An asset symbol or name of only blank rendering identifies nothing in
// a listing, and trim() alone lets it through.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const visibleText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => value.replace(BLANK_RENDERING, "").trim().length > 0,
      "Must contain visible text",
    );
const amount = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const signed = z.string().regex(/^(0|-?[1-9][0-9]{0,77})$/);
const positiveRaw = autonomousRaw.refine((v) => v !== "0");
export const autonomousAssetSchema = z
  .object({
    asset_id: autonomousId,
    chain: z.enum(["solana:mainnet-beta", "solana:devnet"]),
    mint: stockPublicKeySchema,
    token_program: stockPublicKeySchema,
    decimals: z.number().int().min(0).max(18),
    symbol: visibleText(16),
    name: visibleText(100),
    kind: z.enum(["token", "stock_backed"]),
    issuer: z
      .object({ issuer_id: autonomousId, instrument_id: autonomousId })
      .strict()
      .nullable(),
  })
  .strict()
  .refine(
    (v) =>
      v.asset_id === `${v.chain}:${v.mint}` &&
      (v.kind === "stock_backed") === (v.issuer !== null),
  );
export type AutonomousAsset = z.infer<typeof autonomousAssetSchema>;

export const autonomousMarketSchema = z
  .object({
    market_id: autonomousId,
    version_hash: autonomousHash,
    venue: z.enum(["fixture_pump_curve", "fixture_pumpswap", "fixture_route"]),
    base_asset: autonomousAssetSchema,
    quote_asset: autonomousAssetSchema,
  })
  .strict()
  .refine(
    (v) =>
      v.base_asset.asset_id !== v.quote_asset.asset_id &&
      v.base_asset.chain === v.quote_asset.chain &&
      v.version_hash ===
        hash({
          market_id: v.market_id,
          venue: v.venue,
          base_asset: v.base_asset,
          quote_asset: v.quote_asset,
        }),
  );
export type AutonomousMarket = z.infer<typeof autonomousMarketSchema>;
export function marketVersion(
  m: Omit<AutonomousMarket, "version_hash">,
): AutonomousMarket {
  return autonomousMarketSchema.parse({ ...m, version_hash: hash(m) });
}
export function marketClassification(m: AutonomousMarket) {
  return m.base_asset.kind === "stock_backed"
    ? ("stock_backed" as const)
    : m.quote_asset.kind === "stock_backed"
      ? ("stock_paired" as const)
      : ("token" as const);
}

export const AUTONOMOUS_STRATEGIES = Object.freeze([
  "sentiment-flow.v1",
  "liquidity-recovery.v1",
  "quote-residual.v1",
] as const);
export const autonomousStrategyId = z.enum(AUTONOMOUS_STRATEGIES);
export type AutonomousStrategyId = z.infer<typeof autonomousStrategyId>;
export const autonomousMandateSchema = z
  .object({
    version: z.literal(1),
    decision_mode: z.enum(["rules", "fixture_consensus"]),
    target_weight_bps: z.number().int().min(100).max(7500),
    max_position_bps: z.number().int().min(100).max(8000),
    max_order_bps: z.number().int().min(1).max(2500),
    daily_turnover_bps: z.number().int().min(1).max(10000),
    daily_loss_bps: z.number().int().min(1).max(1000),
    minimum_order_usdc_micros: positiveRaw,
    max_spread_bps: z.number().int().min(0).max(200),
    max_impact_bps: z.number().int().min(0).max(200),
    max_slippage_bps: z.number().int().min(0).max(100),
    max_all_in_cost_bps: z.number().int().min(1).max(300),
    mark_max_age_ms: z.number().int().min(1000).max(60000),
    quote_max_age_ms: z.number().int().min(500).max(10000),
    signal_max_age_ms: z.number().int().min(1000).max(300000),
    minimum_event_interval_ms: z.number().int().min(1000).max(3600000),
    simulation_latency_ms: z.number().int().min(500).max(10000),
    wall_clock_step_ms: z.number().int().min(1000).max(60000),
    max_events: z.number().int().min(1).max(64),
    max_data_reads: z.number().int().min(1).max(256),
    max_model_calls: z.number().int().min(0).max(128),
    max_operating_cost_usdc_micros: amount,
    expires_after_ms: z.number().int().min(60000).max(86400000),
  })
  .strict()
  .refine(
    // A fixture-consensus decision is a consensus of model calls: a
    // mandate allowing none can never reach one.
    (v) => v.decision_mode !== "fixture_consensus" || v.max_model_calls > 0,
    {
      path: ["max_model_calls"],
      message: "fixture_consensus mandate must allow model calls",
    },
  )
  .refine(
    (v) =>
      v.target_weight_bps <= v.max_position_bps &&
      v.max_order_bps <= v.max_position_bps &&
      /^(0|[1-9][0-9]{0,19})$/.test(v.minimum_order_usdc_micros) &&
      BigInt(v.minimum_order_usdc_micros) <= 1000000000n,
  );
export type AutonomousMandate = z.infer<typeof autonomousMandateSchema>;
export const DEFAULT_AUTONOMOUS_MANDATE: AutonomousMandate =
  autonomousMandateSchema.parse({
    version: 1,
    decision_mode: "rules",
    target_weight_bps: 5000,
    max_position_bps: 6000,
    max_order_bps: 2500,
    daily_turnover_bps: 10000,
    daily_loss_bps: 500,
    minimum_order_usdc_micros: "25000000",
    max_spread_bps: 100,
    max_impact_bps: 100,
    max_slippage_bps: 50,
    max_all_in_cost_bps: 100,
    mark_max_age_ms: 60000,
    quote_max_age_ms: 10000,
    signal_max_age_ms: 120000,
    minimum_event_interval_ms: 1000,
    simulation_latency_ms: 500,
    wall_clock_step_ms: 1500,
    max_events: 16,
    max_data_reads: 32,
    max_model_calls: 0,
    max_operating_cost_usdc_micros: "0",
    expires_after_ms: 3600000,
  });
export const autonomousStartSchema = z
  .object({
    expected_room_revision: z.number().int().positive(),
    expected_options_hash: autonomousHash,
    mode: z.literal("paper"),
    market_id: autonomousId,
    strategy_id: autonomousStrategyId,
    mandate: autonomousMandateSchema,
  })
  .strict();
export const autonomousRunCommandSchema = z
  .object({ expected_run_revision: z.number().int().positive() })
  .strict();
export type AutonomousStart = z.infer<typeof autonomousStartSchema>;
export type AutonomousRunCommand = z.infer<typeof autonomousRunCommandSchema>;

export const autonomousMarkSchema = z
  .object({
    asset_id: autonomousId,
    observed_at_ms: autonomousTime,
    available_at_ms: autonomousTime,
    expires_at_ms: autonomousTime,
    price_usdc_micros_per_scaled_unit: positiveRatioSchema,
    multiplier: positiveRatioSchema,
  })
  .strict()
  .refine(
    (v) =>
      v.observed_at_ms <= v.available_at_ms &&
      v.available_at_ms < v.expires_at_ms,
  );
export type AutonomousMark = z.infer<typeof autonomousMarkSchema>;
const autonomousSnapshotObject = z
  .object({
    schema_version: z.literal(1),
    evidence_mode: z.literal("synthetic_fixture"),
    event_id: autonomousId,
    source_id: autonomousId,
    source_hash: autonomousHash,
    market_id: autonomousId,
    market_version_hash: autonomousHash,
    event_at_ms: autonomousTime,
    available_at_ms: autonomousTime,
    decision_at_ms: autonomousTime,
    base_mark: autonomousMarkSchema.nullable(),
    quote_mark: autonomousMarkSchema.nullable(),
    signal_observed_at_ms: autonomousTime,
    signal_available_at_ms: autonomousTime,
    signal_expires_at_ms: autonomousTime,
    sentiment_bps: z.number().int().min(-10000).max(10000),
    flow_bps: z.number().int().min(-10000).max(10000),
    independent_sources: z.number().int().min(0).max(100),
    liquidity_bps: z.number().int().min(0).max(20000),
    quote_normalized_residual_bps: z.number().int().min(-10000).max(10000),
    spread_bps: z.number().int().min(0).max(10000),
    impact_bps: z.number().int().min(0).max(10000),
    route_available: z.boolean(),
    execution_available: z.boolean(),
    quote_observed_at_ms: autonomousTime,
    quote_expires_at_ms: autonomousTime,
    trading_fee_bps: z.number().int().min(0).max(1000),
    execution_fee_quote_raw: autonomousRaw,
    stock_session_available: z.boolean(),
    stock_evidence_expires_at_ms: autonomousTime,
    fixture_model_agreement: z.boolean(),
    data_cost_usdc_micros: amount,
  })
  .strict();
export const autonomousSnapshotSchema = autonomousSnapshotObject.refine(
  (v) =>
    // A decision snapshot cannot use inputs that only become available
    // after the decision: that is lookahead, not a stale-but-honest read.
    // Expiry before the decision stays representable for downstream refusal.
    v.event_at_ms <= v.available_at_ms &&
    v.available_at_ms <= v.decision_at_ms &&
    v.signal_observed_at_ms <= v.signal_available_at_ms &&
    v.signal_available_at_ms <= v.decision_at_ms &&
    v.quote_observed_at_ms <= v.decision_at_ms &&
    // A signal that expires at or before it becomes available was
    // never usable (the mark schema requires the same live window);
    // expiry before the decision stays representable as stale.
    v.signal_available_at_ms < v.signal_expires_at_ms &&
    (v.base_mark === null || v.base_mark.available_at_ms <= v.decision_at_ms) &&
    (v.quote_mark === null ||
      v.quote_mark.available_at_ms <= v.decision_at_ms) &&
    (v.base_mark === null ||
      v.quote_mark === null ||
      v.base_mark.asset_id !== v.quote_mark.asset_id),
  "Snapshot inputs must be available by decision time, with distinct mark assets",
);
export type AutonomousSnapshot = z.infer<typeof autonomousSnapshotSchema>;
/** Execution observations contain no future sentiment, provider opinions or strategy signals. */
export const autonomousExecutionObservationSchema =
  autonomousSnapshotObject.pick({
    schema_version: true,
    evidence_mode: true,
    event_id: true,
    source_id: true,
    source_hash: true,
    market_id: true,
    market_version_hash: true,
    event_at_ms: true,
    available_at_ms: true,
    base_mark: true,
    quote_mark: true,
    spread_bps: true,
    impact_bps: true,
    route_available: true,
    execution_available: true,
    quote_observed_at_ms: true,
    quote_expires_at_ms: true,
    trading_fee_bps: true,
    execution_fee_quote_raw: true,
    stock_session_available: true,
    stock_evidence_expires_at_ms: true,
  })
  .refine(
    (v) =>
      // The pick() dropped the snapshot's causal refine: an execution
      // observation is a projection of a decision snapshot, so it cannot
      // become available before its event, its two marks cannot name one
      // asset, and its quote cannot expire before it was observed.
      v.event_at_ms <= v.available_at_ms &&
      (v.base_mark === null ||
        v.quote_mark === null ||
        v.base_mark.asset_id !== v.quote_mark.asset_id) &&
      v.quote_observed_at_ms < v.quote_expires_at_ms,
    "Execution observation must be causal, with distinct mark assets and a live quote window",
  );
export type AutonomousMarketObservation = z.infer<
  typeof autonomousExecutionObservationSchema
>;

export const autonomousAdmissionSchema = z
  .object({
    schema_version: z.literal(1),
    mode: z.literal("paper"),
    evidence_mode: z.literal("synthetic_fixture"),
    admission_id: autonomousId,
    admission_hash: autonomousHash,
    reservation_id: autonomousId,
    owner_id: autonomousId,
    project_id: autonomousId,
    room_id: autonomousId,
    book_id: autonomousId,
    run_id: autonomousId,
    run_epoch: z.number().int().positive(),
    authorization_hash: autonomousHash,
    strategy_hash: autonomousHash,
    policy_version: z.literal("autonomous-risk.v1"),
    analysis_snapshot_hash: autonomousHash,
    execution_snapshot_hash: autonomousHash,
    decision_evidence_hash: autonomousHash.nullable(),
    quote_hash: autonomousHash,
    market_pin: autonomousMarketSchema,
    side: z.enum(["buy", "sell"]),
    base_raw: positiveRaw,
    quote_gross_raw: positiveRaw,
    fee_quote_raw: autonomousRaw,
    asset_deltas: z
      .array(
        z
          .object({
            asset_id: autonomousId,
            max_debit_raw: autonomousRaw,
            min_credit_raw: autonomousRaw,
          })
          .strict(),
      )
      .length(2),
    fee_reserves: z
      .array(
        z.object({ asset_id: autonomousId, raw_units: autonomousRaw }).strict(),
      )
      .max(2),
    admitted_at_ms: autonomousTime,
    expires_at_ms: autonomousTime,
  })
  .strict()
  .refine((v) => v.expires_at_ms >= v.admitted_at_ms, {
    path: ["expires_at_ms"],
    message: "expires_at_ms must not precede admitted_at_ms",
  })
  .refine(
    (v) => {
      // The two deltas are the pinned market's two legs: naming one asset
      // twice (or a foreign asset) would leave the other leg's debit/credit
      // unconstrained by the admission that supposedly bounds it.
      const legs = new Set([
        v.market_pin.base_asset.asset_id,
        v.market_pin.quote_asset.asset_id,
      ]);
      const deltaIds = v.asset_deltas.map((delta) => delta.asset_id);
      const feeIds = v.fee_reserves.map((reserve) => reserve.asset_id);
      return (
        deltaIds.length === legs.size &&
        deltaIds.every((id) => legs.has(id)) &&
        feeIds.every((id) => legs.has(id)) &&
        new Set(deltaIds).size === deltaIds.length &&
        new Set(feeIds).size === feeIds.length
      );
    },
    "Admission deltas must name each pinned market leg once, with one fee reserve per asset",
  );
export type AutonomousAdmission = z.infer<typeof autonomousAdmissionSchema>;

export interface AutonomousBalance {
  base_raw: string;
  quote_raw: string;
}
export interface AutonomousRiskDay {
  opening_equity_usdc_micros: string;
  turnover_usdc_micros: string;
}
export interface AutonomousBook extends AutonomousBalance {
  book_id: string;
  initial_quote_raw: string;
  initial_equity_usdc_micros: string;
  cost_basis_usdc_micros: string;
  realized_pnl_usdc_micros: string;
  trading_cost_usdc_micros: string;
  operating_cost_usdc_micros: string;
  high_water_usdc_micros: string;
  maximum_drawdown_bps: number;
  risk_days: Record<string, AutonomousRiskDay>;
  loss_paused: boolean;
  benchmark_base: AutonomousBalance & {
    initialized: boolean;
    fees_usdc_micros: string;
    available_at_ms: number | null;
  };
  benchmark_quote: AutonomousBalance;
  last_snapshot: AutonomousMarketObservation | null;
  as_of_ms: number;
  previous_liquidity_bps: number | null;
}
export interface AutonomousReceipt {
  receipt_id: string;
  event_id: string;
  sequence: number;
  run_epoch: number;
  status: "filled" | "held" | "refused" | "no_fill";
  action: "buy" | "sell" | "hold" | "reduce" | "target";
  reason: string;
  candidate_id: string;
  strategy_hash: string;
  analysis_snapshot_hash: string;
  execution_snapshot_hash: string;
  decision_evidence_hash: string | null;
  decision_source: "rules" | "synthetic_consensus";
  decision_at_ms: number;
  settled_at_ms: number;
  simulation_latency_ms: number;
  base_raw: string;
  quote_gross_raw: string;
  fee_quote_raw: string;
  admission_hash: string | null;
  original_attempt_id: string | null;
  balances: AutonomousBalance;
  equity_usdc_micros: string | null;
  previous_hash: string;
  receipt_hash: string;
  decision_diagnostics: {
    envelope_hash: string;
    selection_hash: string;
    outcome: "candidate" | "abstain";
    reason: string;
    providers: Array<{
      provider_id: string;
      model_id: string;
      confidence_semantics: string;
      top_probability: number;
      top_two_margin: number;
      normalized_choice_confidence: number;
      available_at_ms: number;
    }>;
  } | null;
}
export interface AutonomousPending {
  attempt_id: string;
  admission: AutonomousAdmission;
  snapshot: AutonomousSnapshot;
  execution_snapshot: AutonomousMarketObservation;
  candidate_id: string;
  decision_source: "rules" | "synthetic_consensus";
  settle_due_ms: number;
  turnover_usdc_micros: string;
  base_reserved_raw: string;
  quote_reserved_raw: string;
}
export type AutonomousRunStatus =
  | "starting"
  | "running"
  | "paused"
  | "awaiting_original"
  | "completed"
  | "stopped";
export interface AutonomousRunView {
  run_id: string;
  book_id: string;
  room_id: string;
  project_id: string;
  revision: number;
  epoch: number;
  status: AutonomousRunStatus;
  mode: "paper";
  evidence_mode: "synthetic_fixture";
  market: AutonomousMarket;
  strategy_id: AutonomousStrategyId;
  strategy_version: 1;
  strategy_hash: string;
  mandate: AutonomousMandate;
  source_hash: string;
  start_options_hash: string;
  created_at_ms: number;
  expires_at_ms: number;
  next_due_ms: number | null;
  cursor: number;
  total_events: number;
  reason: string | null;
  balances: AutonomousBalance;
  initial_quote_raw: string;
  valuation: {
    status: "available" | "unavailable";
    equity_usdc_micros: string | null;
    reason: string | null;
    base_mark: AutonomousMark | null;
    quote_mark: AutonomousMark | null;
  };
  pending_original: {
    attempt_id: string;
    admission_hash: string;
    run_epoch: number;
    base_reserved_raw: string;
    quote_reserved_raw: string;
    settle_due_ms: number;
  } | null;
  metrics: {
    trading_pnl_usdc_micros: string | null;
    after_cost_pnl_usdc_micros: string | null;
    realized_pnl_usdc_micros: string;
    trading_cost_usdc_micros: string;
    operating_cost_usdc_micros: string;
    maximum_drawdown_bps: number;
    turnover_usdc_micros: string;
    fills: number;
    holds: number;
    rejections: number;
    no_fills: number;
    data_reads: number;
    synthetic_model_calls: number;
    mean_simulation_latency_ms: number;
  };
  benchmarks: {
    base_hold_equity_usdc_micros: string | null;
    quote_hold_equity_usdc_micros: string | null;
    base_hold_fees_usdc_micros: string;
    assumptions: string;
  };
  receipts: AutonomousReceipt[];
  live_execution_available: false;
}
export interface AutonomousDeskView {
  room_id: string;
  project_id: string;
  revision: number;
  start_options_hash: string;
  capabilities: {
    mode: "paper";
    autonomous: true;
    source: "synthetic_fixture";
    paid_models: false;
    live_execution: false;
    default_mandate: AutonomousMandate;
  };
  markets: Array<{
    market: AutonomousMarket;
    classification: "token" | "stock_backed" | "stock_paired";
    initial_quote_raw: string;
    description: string;
  }>;
  strategies: Array<{
    strategy_id: AutonomousStrategyId;
    version: 1;
    name: string;
    hypothesis: string;
    falsification: string;
  }>;
  runs: AutonomousRunView[];
}
export type AutonomousNextWake = { next_due_ms: number | null };
export type AutonomousSchedule = (wake: AutonomousNextWake) => Promise<void>;
export type AutonomousMoney = ExactRatio;
// Retained for consumers that need strict signed metric parsing without floating point.
export const autonomousSignedAmountSchema = signed;

