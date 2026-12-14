import { z } from "zod";
import { assert, noSecrets, hasVisibleLabel } from "../common";
import type { ExactRatio, StockAmountContext } from "../stock-assets/contracts";
import { stockRawAmountSchema } from "../stock-assets/contracts";

export const PAPER_VERSION = "spawn.paper-trading.v1" as const;
export const ACCOUNTING_VERSION = "risk-accounting.v2" as const;
export const FIXTURE_SOURCE = "fixture:spyx-v1" as const;
export const USDC_DECIMALS = 6;
const raw = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const positiveRaw = raw.refine((v) => /^[1-9][0-9]{0,77}$/.test(v));
// A mint, issuer, instrument, snapshot or quote identifier of only
// blank rendering names nothing, and trim() alone lets it through.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const identifier = z
  .string()
  .min(1)
  .max(160)
  .refine(
    (value) => value.replace(BLANK_RENDERING, "").trim().length > 0,
    "Must contain visible text",
  );
const visibleIdentifier = identifier.refine(hasVisibleLabel, "Must contain visible text");
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const bps = z.number().int().min(0).max(10000);
const ratio = z
  .object({ numerator: positiveRaw, denominator: positiveRaw })
  .strict();
export const paperInstrument = z
  .object({
    chain: z.enum(["solana:mainnet-beta", "solana:devnet"]),
    mint: visibleIdentifier,
    issuer_id: visibleIdentifier,
    instrument_id: visibleIdentifier,
  })
  .strict();
export type PaperInstrument = z.infer<typeof paperInstrument>;
export const paperStrategyDefinition = z
  .object({
    version: z.literal(1),
    mode: z.literal("paper"),
    preset: z.enum(["index-allocation.v1", "owner-paper.v1"]),
    accounting_version: z.literal(ACCOUNTING_VERSION),
    instrument: paperInstrument,
    prompt: z.string().max(8192).refine(noSecrets).nullable(),
    target_weight_bps: bps,
    lower_weight_bps: bps,
    upper_weight_bps: bps,
    decision_interval_ms: z.number().int().min(1_800_000).max(86_400_000),
    max_order_bps: bps,
    daily_turnover_bps: bps,
    max_position_bps: bps,
    minimum_order_usdc_micros: positiveRaw,
    mark_max_age_ms: z.number().int().positive().max(60_000),
    quote_max_age_ms: z.number().int().positive().max(10_000),
    max_adverse_impact_bps: bps.max(100),
    max_all_in_deviation_bps: bps.max(100),
    max_round_trip_loss_bps: bps.max(200),
    max_slippage_bps: bps.max(50),
    daily_loss_bps: bps.refine((v) => v > 0),
    simulation_latency_ms: z.number().int().min(500).max(60_000),
    data_budget: z
      .object({
        source_id: z.literal(FIXTURE_SOURCE),
        endpoint: z.literal("local/replay"),
        max_calls: z.number().int().min(0).max(10000),
        max_cost_usdc_micros: raw,
        min_refresh_ms: z.number().int().min(0).max(86_400_000),
        max_retries: z.number().int().min(0).max(3),
      })
      .strict(),
  })
  .strict()
  .refine(
    (s) =>
      s.lower_weight_bps < s.target_weight_bps &&
      s.target_weight_bps < s.upper_weight_bps &&
      s.upper_weight_bps <= s.max_position_bps &&
      s.max_position_bps < 10000 &&
      s.max_order_bps > 0 &&
      s.daily_turnover_bps > 0,
  );
export type PaperStrategyDefinition = z.infer<typeof paperStrategyDefinition>;
export interface PaperStrategy {
  strategy_id: string;
  version: number;
  definition_hash: string;
  definition: PaperStrategyDefinition;
}
export function indexAllocationDefinition(
  instrument: PaperInstrument,
): PaperStrategyDefinition {
  return paperStrategyDefinition.parse({
    version: 1,
    mode: "paper",
    preset: "index-allocation.v1",
    accounting_version: ACCOUNTING_VERSION,
    instrument,
    prompt: null,
    target_weight_bps: 5000,
    lower_weight_bps: 4500,
    upper_weight_bps: 5500,
    decision_interval_ms: 1_800_000,
    max_order_bps: 2500,
    daily_turnover_bps: 5000,
    max_position_bps: 6000,
    minimum_order_usdc_micros: "25000000",
    mark_max_age_ms: 60_000,
    quote_max_age_ms: 10_000,
    max_adverse_impact_bps: 100,
    max_all_in_deviation_bps: 100,
    max_round_trip_loss_bps: 200,
    max_slippage_bps: 50,
    daily_loss_bps: 200,
    simulation_latency_ms: 500,
    data_budget: {
      source_id: FIXTURE_SOURCE,
      endpoint: "local/replay",
      max_calls: 1000,
      max_cost_usdc_micros: "0",
      min_refresh_ms: 1000,
      max_retries: 0,
    },
  });
}

const amountContext = z
  .object({ decimals: z.number().int().min(0).max(18), multiplier: ratio })
  .strict();
export const paperMark = z
  .object({
    source_id: z.literal(FIXTURE_SOURCE),
    observed_at_ms: timestamp,
    valid_until_ms: timestamp,
    price_usdc_micros_per_scaled_unit: ratio,
    amount_context: amountContext,
  })
  .strict()
  .refine((m) => m.valid_until_ms >= m.observed_at_ms);
export type PaperMark = z.infer<typeof paperMark>;
const paperSessionBase = z
  .object({
    status: z.enum(["regular", "closed", "halted", "unavailable"]),
    calendar: z.literal("America/New_York"),
    verified: z.boolean(),
    opens_at_ms: timestamp,
    closes_at_ms: timestamp,
  })
  .strict();

function makePaperSnapshotSchema<T extends z.ZodTypeAny>(sessionSchema: T) {
  return z
    .object({
      snapshot_id: visibleIdentifier,
      evidence_mode: z.literal("fixture"),
      source_id: z.literal(FIXTURE_SOURCE),
      endpoint: z.literal("local/replay"),
      instrument: paperInstrument,
      observed_at_ms: timestamp,
      data_cost_usdc_micros: raw,
      retry_count: z.number().int().nonnegative().max(3),
      issuer_status: z.enum(["eligible", "halted", "unavailable"]),
      issuer_evidence_expires_at_ms: timestamp,
      session: sessionSchema,
      mark: paperMark.nullable(),
      unavailable_reason: z.string().max(240).nullable(),
    })
    .strict();
}

export const paperSnapshot = makePaperSnapshotSchema(
  paperSessionBase.refine((s) => s.closes_at_ms >= s.opens_at_ms, {
    path: ["closes_at_ms"],
    message: "session closes_at_ms must not precede opens_at_ms",
  }),
).refine(
  // The fixture producer spells availability one way: a price carries a
  // mark and no reason, no price carries no mark and the reason. A fresh
  // snapshot carrying both declares its data unavailable while decide()
  // trades on the mark, and a blank reason names no unavailability at
  // all. Historical re-reads keep the old rule (see below), so a retained
  // attempt still settles. No mark with no reason stays accepted.
  (s) =>
    s.unavailable_reason === null ||
    (s.mark === null &&
      s.unavailable_reason.replace(BLANK_RENDERING, "").trim().length > 0),
  {
    path: ["unavailable_reason"],
    message:
      "unavailable_reason must be null when a mark is present and must contain visible text otherwise",
  },
);
const historicalPaperSnapshot = makePaperSnapshotSchema(paperSessionBase);
export type PaperSnapshot = z.infer<typeof paperSnapshot>;
export const paperQuoteObservation = z
  .object({
    quote_id: visibleIdentifier,
    snapshot_id: visibleIdentifier,
    source_id: z.literal(FIXTURE_SOURCE),
    evidence_mode: z.literal("fixture"),
    side: z.enum(["buy", "sell"]),
    stock_raw_units: stockRawAmountSchema.refine((v) => v !== "0"),
    gross_usdc_micros: positiveRaw,
    trading_fee_usdc_micros: raw,
    execution_fee_usdc_micros: raw,
    observed_at_ms: timestamp,
    available_at_ms: timestamp,
    valid_until_ms: timestamp,
    amount_context: amountContext,
    adverse_impact_bps: bps,
    round_trip_loss_bps: bps,
  })
  .strict()
  .refine(
    (q) =>
      q.observed_at_ms <= q.available_at_ms &&
      q.available_at_ms <= q.valid_until_ms,
  );
export type PaperQuoteObservation = z.infer<typeof paperQuoteObservation>;
export const paperReplayCommand = z
  .object({
    expected_strategy_version: z.number().int().positive(),
    decision_at_ms: timestamp,
    snapshot: paperSnapshot,
    quote_observations: z.array(paperQuoteObservation).max(16),
  })
  .strict()
  .refine(
    (v) =>
      new Set(v.quote_observations.map((q) => q.quote_id)).size ===
      v.quote_observations.length,
  )
  .refine(
    (v) =>
      v.quote_observations.every(
        (q) => q.snapshot_id === v.snapshot.snapshot_id,
      ),
    {
      path: ["quote_observations"],
      message:
        "quote_observations snapshot_id must match snapshot.snapshot_id",
    },
  );
export const historicalPaperReplayCommand = z
  .object({
    expected_strategy_version: z.number().int().positive(),
    decision_at_ms: timestamp,
    snapshot: historicalPaperSnapshot,
    quote_observations: z.array(paperQuoteObservation).max(16),
  })
  .strict()
  .refine(
    (v) =>
      new Set(v.quote_observations.map((q) => q.quote_id)).size ===
      v.quote_observations.length,
  );
export type PaperReplayCommand = z.infer<typeof paperReplayCommand>;
export const paperInitializeCommand = z
  .object({ expected_room_revision: z.number().int().positive() })
  .strict();
export const paperSaveStrategyCommand = z
  .object({
    expected_strategy_version: z.number().int().positive(),
    definition: paperStrategyDefinition,
  })
  .strict();
export const paperCashFlowCommand = z
  .object({
    at_ms: timestamp,
    kind: z.enum([
      "deposit",
      "withdrawal",
      "execution_fee",
      "restrict_rent",
      "recover_rent",
      "lose_rent",
    ]),
    amount_usdc_micros: positiveRaw,
  })
  .strict();
export type PaperCashFlowCommand = z.infer<typeof paperCashFlowCommand>;
export function parsePaper<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  assert(parsed.success, "TRADING_COMMAND_INVALID", 422);
  return parsed.data;
}

export interface RiskDay {
  day: string;
  opening_equity_usdc_micros: string;
  deposits_usdc_micros: string;
  withdrawals_usdc_micros: string;
  turnover_usdc_micros: string;
}
export interface PaperReservation {
  attempt_id: string;
  risk_day: string;
  cash_usdc_micros: string;
  stock_raw_units: string;
  turnover_usdc_micros: string;
}
export interface PaperPortfolio {
  version: typeof PAPER_VERSION;
  accounting_version: typeof ACCOUNTING_VERSION;
  mode: "paper";
  revision: number;
  instrument: PaperInstrument;
  strategy: PaperStrategy;
  initial_equity_usdc_micros: string;
  cash_usdc_micros: string;
  stock_raw_units: string;
  cost_basis_usdc_micros: string;
  realized_pnl_usdc_micros: string;
  trading_fees_usdc_micros: string;
  execution_costs_usdc_micros: string;
  restricted_rent_usdc_micros: string;
  admitted_deposits_usdc_micros: string;
  owner_withdrawals_usdc_micros: string;
  last_mark: PaperMark | null;
  risk_days: Record<string, RiskDay>;
  reservations: Record<string, PaperReservation>;
  loss_paused_at_ms: number | null;
  last_decision_at_ms: number | null;
  as_of_ms: number;
  data_usage: {
    calls: number;
    cost_usdc_micros: string;
    last_read_at_ms: number | null;
  };
  benchmark: {
    cash_usdc_micros: string;
    stock_raw_units: string;
    initialized_at_ms: number | null;
    unavailable_reason: string | null;
  };
  event_count: number;
  ledger_hash: string;
}
export interface PaperDecision {
  action: "buy" | "sell" | "hold" | "refuse";
  reason: string;
  stock_raw_units: string;
  mark_notional_usdc_micros: string;
  equity_usdc_micros: string | null;
  weight_bps: number | null;
}
export interface PaperAttempt {
  attempt_id: string;
  mode: "paper";
  source: "fixture";
  strategy: PaperStrategy;
  input: PaperReplayCommand;
  input_hash: string;
  decision: PaperDecision;
  accepted_quote: PaperQuoteObservation | null;
  reservation: PaperReservation | null;
  status: "pending" | "filled" | "held" | "refused" | "no_fill";
  receipt_id: string | null;
}
export interface PaperReceipt {
  receipt_id: string;
  attempt_id: string;
  mode: "paper";
  evidence_mode: "fixture";
  accounting_version: typeof ACCOUNTING_VERSION;
  strategy_id: string;
  strategy_version: number;
  strategy_hash: string;
  snapshot_id: string;
  snapshot_hash: string;
  decision_at_ms: number;
  settled_at_ms: number;
  status: Exclude<PaperAttempt["status"], "pending">;
  reason: string;
  decision: PaperDecision;
  accepted_quote: PaperQuoteObservation | null;
  fill_observation: PaperQuoteObservation | null;
  simulation_latency_ms: number;
  simulated: true;
  cash_usdc_micros: string;
  stock_raw_units: string;
  cost_basis_usdc_micros: string;
  realized_pnl_usdc_micros: string;
  execution_costs_usdc_micros: string;
  risk_day: RiskDay;
  ledger_hash: string;
}
export interface PaperLedgerEvent {
  sequence: number;
  event_id: string;
  kind: string;
  at_ms: number;
  previous_hash: string;
  payload: unknown;
  event_hash: string;
}
// These are event-time quantities. No multiplier is looked up again when replaying a fill.
export type EventTimeAmountContext = StockAmountContext;
export type UsdcMicrosPerScaledUnit = ExactRatio;

