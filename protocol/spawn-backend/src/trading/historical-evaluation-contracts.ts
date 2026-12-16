import { z } from "zod";
import { hash } from "../common";
import { FIXED_REGISTER } from "./causal/controls-domain";
import {
  researchAssetSchema, researchClock, researchHash, researchId, researchPartition,
  researchQualificationSchema, type ResearchDataset,
} from "./trusted-research-contracts";

export const HISTORICAL_IMPLEMENTATION = "historical-evaluation-kernel.v4";
export const HISTORICAL_ARMS = ["sentiment-flow", "price-flow-only", "quote-residual",
  "delayed-residual", "earlier-semantic-donor", "training-average-exposure"] as const;
export type HistoricalArm = typeof HISTORICAL_ARMS[number];
export const HISTORICAL_STRESSES = [
  { id: "fee1-min-delay500", fee_multiplier: 1, minimum_delay_ms: 500 },
  { id: "fee2-min-delay2000", fee_multiplier: 2, minimum_delay_ms: 2000 },
] as const;
export const HISTORICAL_LIMITS = Object.freeze({
  cells: 48, decisions: 64, samples: 32, assets: 8, record_bytes: 8192,
  attempt_bytes: 3072, inference_bytes: 384 * 1024, refusal_bytes: 16 * 1024,
  slot_bytes: 2 * 1024 * 1024, total_work: 20_000_000, chunk_work: 4096,
  replicates: 1999, tail_size: 52, minimum_units: 20,
});
export const HISTORICAL_FIXED_RISK = {
  target_weight_bps: 5000, max_position_bps: 6000, max_order_bps: 2500,
  daily_turnover_bps: 10000, daily_loss_bps: 500, minimum_order_value: { numerator: "25", denominator: "1" },
  max_spread_bps: 100, max_impact_bps: 100, max_slippage_bps: 50, max_all_in_cost_bps: 100,
} as const;
export const HISTORICAL_FIXED_SUCCESS = {
  minimum_coverage_bps: 10000, minimum_mean_effect: { numerator: "1", denominator: "10000" },
  drawdown_rule: "sentiment-not-worse-than-every-control", family_rule: "all-ten-final-contrasts",
} as const;
export const HISTORICAL_FAMILY = HISTORICAL_STRESSES.flatMap(stress =>
  HISTORICAL_ARMS.slice(1).map(control => `${stress.id}:sentiment-flow-minus-${control}`));

// Refinements are continuable: a component the regex already refused
// (decimal-form text, a zero denominator) still reaches the arithmetic
// below, so every BigInt conversion is gated on the lexical shape first
// and an invalid ratio is a validation failure, never a thrown error.
const ratioLexical = (value: { numerator: string; denominator: string }) =>
  /^(0|-?[1-9][0-9]{0,617})$/.test(value.numerator) &&
  /^[1-9][0-9]{0,617}$/.test(value.denominator);
export const historicalRatioSchema = z.object({
  numerator: z.string().regex(/^(0|-?[1-9][0-9]{0,617})$/),
  denominator: z.string().regex(/^[1-9][0-9]{0,617}$/),
}).strict().refine(v => {
  // The kernel's rational() always emits the reduced form (zero as 0/1),
  // and these ratios are hashed into attempt/cell/report identities: a
  // non-reduced spelling of the same value would hash as a different
  // attempt while comparing equal everywhere else.
  if (!ratioLexical(v)) return false;
  const numerator = BigInt(v.numerator), denominator = BigInt(v.denominator);
  let a = numerator < 0n ? -numerator : numerator, b = denominator;
  while (b) { const rest = a % b; a = b; b = rest; }
  return numerator.toString(2).replace("-", "").length <= 2048 &&
    denominator.toString(2).length <= 2048 &&
    (numerator === 0n ? denominator === 1n : a === 1n);
});
const raw = z.string().regex(/^(0|-?[1-9][0-9]{0,95})$/);
const unsignedRaw = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
const reason = z.string().regex(/^[A-Z0-9_:-]{1,160}$/);
const arm = z.enum(HISTORICAL_ARMS);
const stressId = z.enum(["fee1-min-delay500", "fee2-min-delay2000"]);
const split = z.object({ partition: researchPartition, start_ms: researchClock, end_ms: researchClock,
  decisions: z.array(researchClock).min(1).max(HISTORICAL_LIMITS.decisions) }).strict();
export const historicalRegistrationSchema = z.object({
  version: z.literal("spawn.historical-registration.v1"), implementation_version: z.literal(HISTORICAL_IMPLEMENTATION),
  dataset_id: researchId, dataset_hash: researchHash, allocation_id: researchHash,
  dataset_version: z.literal("trusted_fixture_dataset_v1"), normalizer_version: z.literal("trusted_fixture_normalizer_v1"),
  assets: z.tuple([researchAssetSchema, researchAssetSchema]), source_manifest_hash: researchHash,
  partition_record_counts: z.tuple([z.number().int().min(1).max(128), z.number().int().min(1).max(128), z.number().int().min(1).max(128)]),
  fixed_register_hash: researchHash,
  arms: z.tuple([z.literal("sentiment-flow"), z.literal("price-flow-only"), z.literal("quote-residual"),
    z.literal("delayed-residual"), z.literal("earlier-semantic-donor"), z.literal("training-average-exposure")]),
  stresses: z.tuple([
    z.object({ id: z.literal("fee1-min-delay500"), fee_multiplier: z.literal(1), minimum_delay_ms: z.literal(500) }).strict(),
    z.object({ id: z.literal("fee2-min-delay2000"), fee_multiplier: z.literal(2), minimum_delay_ms: z.literal(2000) }).strict(),
  ]),
  splits: z.tuple([split, split, split]),
  estimator: z.literal("fixed-trailing-arithmetic-mean.v1"),
  trailing_offsets_ms: z.array(z.number().int().positive().max(86_400_000)).min(1).max(HISTORICAL_LIMITS.samples),
  mark_max_age_ms: z.number().int().positive().max(60_000),
  max_leg_skew_ms: z.number().int().nonnegative().max(60_000),
  label_horizon_ms: z.number().int().min(2000).max(60_000),
  purge_ms: z.number().int().nonnegative().max(86_400_000),
  embargo_ms: z.number().int().nonnegative().max(86_400_000),
  semantic_delay_ms: z.number().int().positive().max(60_000),
  initial_quote_raw: unsignedRaw.refine(v => /^(0|[1-9][0-9]{0,29})$/.test(v) && BigInt(v) > 0n), valuation_currency: z.literal("fixture-usd"),
  execution_rule: z.literal("explicit-depth-price-fees-and-fill-time.v1"),
  cost_rule: z.literal("all-attempt-data-model-operating;failed-on-refusal-no-fill;native-on-fill.v1"),
  fit_rule: z.literal("training-post-attempt-mean-base-weight.v1"),
  donor_rule: z.literal("strictly-earlier-in-split-semantic-cluster-hash.v1"),
  risk_day_rule: z.literal("UTC-day-first-scheduled-decision-pre-cost-equity.v1"),
  shuffle_seed: z.literal(1729),
  risk: z.object({ target_weight_bps: z.literal(5000), max_position_bps: z.literal(6000), max_order_bps: z.literal(2500),
    daily_turnover_bps: z.literal(10000), daily_loss_bps: z.literal(500),
    minimum_order_value: z.object({ numerator: z.literal("25"), denominator: z.literal("1") }).strict(),
    max_spread_bps: z.literal(100), max_impact_bps: z.literal(100), max_slippage_bps: z.literal(50),
    max_all_in_cost_bps: z.literal(100) }).strict(),
  success: z.object({ minimum_coverage_bps: z.literal(10000),
    minimum_mean_effect: z.object({ numerator: z.literal("1"), denominator: z.literal("10000") }).strict(),
    drawdown_rule: z.literal("sentiment-not-worse-than-every-control"), family_rule: z.literal("all-ten-final-contrasts") }).strict(),
  inference: z.object({ method: z.literal("paired-block-and-whole-cluster.v1"),
    seed: z.number().int().min(1).max(0xffffffff), replicates: z.literal(1999), minimum_blocks: z.literal(20),
    minimum_clusters: z.literal(20), chronological_block_decisions: z.number().int().min(1).max(32),
    dependence: z.enum(["declared-fixture-stationary-blocks-exchangeable-clusters", "unavailable"]),
    qualification: z.literal("unqualified_fixture"), alpha: z.literal("0.05"),
    quantile: z.literal("floor-p-times-n-minus-one"), centering: z.literal("resampled-mean-minus-observed-mean"),
    intervals: z.literal("union-of-percentile-and-basic-over-both-methods"),
    p_value: z.literal("one-plus-null-centered-exceedances-over-2000"), correction: z.literal("Holm-complete-family"),
    family: z.array(researchId).length(10) }).strict(),
}).strict().refine(registration => {
  // validateRegistration refuses all of these against a dataset, but the
  // schema alone accepted them: splits out of train/calibration/final
  // order, decisions before their split or inside the label+purge tail,
  // overlapping splits inside the embargo, duplicated trailing offsets,
  // one asset listed as both legs, and an inference family that is not
  // the frozen ten contrasts in order. A registration is the frozen
  // preregistration; none of those shapes can be validated or run.
  const partitions = ["train", "calibration", "final"];
  return registration.assets[0].asset_id !== registration.assets[1].asset_id &&
    new Set(registration.trailing_offsets_ms).size ===
      registration.trailing_offsets_ms.length &&
    registration.inference.family.every((id, index) =>
      id === HISTORICAL_FAMILY[index]) &&
    registration.splits.every((split, index) =>
      split.partition === partitions[index] &&
      split.start_ms < split.end_ms &&
      (index === 0 || split.start_ms >=
        registration.splits[index - 1].end_ms + registration.embargo_ms) &&
      split.decisions.every((at, decision) =>
        at >= split.start_ms &&
        at + registration.label_horizon_ms + registration.purge_ms <
          split.end_ms &&
        (decision === 0 ||
          at > split.decisions[decision - 1] +
            registration.label_horizon_ms)));
});
export type HistoricalRegistration = z.infer<typeof historicalRegistrationSchema>;

export const historicalBalanceSchema = z.object({ asset_id: researchId, raw }).strict();
export type HistoricalBalance = z.infer<typeof historicalBalanceSchema>;
const charge = z.object({ kind: z.enum(["data", "model", "operating", "failed_attempt", "native", "venue"]),
  asset_id: researchId, amount_raw: z.string().regex(/^(0|[1-9][0-9]{0,95})$/) }).strict();
export const historicalAttemptSchema = z.object({
  index: z.number().int().min(0).max(63), decision_id: researchHash, decision_at_ms: researchClock,
  feature_at_ms: researchClock, donor_at_ms: researchClock.nullable(), fill_at_ms: researchClock.nullable(),
  score_at_ms: researchClock, actual_delay_ms: z.number().int().nonnegative().nullable(),
  risk_day: z.number().int().nonnegative(), day_opening_equity: historicalRatioSchema.nullable(),
  day_opening_input_hash: researchHash.nullable(),
  outcome: z.enum(["filled", "held", "refused", "no_fill", "failed"]), reason,
  action: z.enum(["hold", "target", "reduce", "refuse"]), target_weight_bps: z.number().int().min(0).max(10000).nullable(),
  achieved_base_weight_bps: z.number().int().min(0).max(10000).nullable(),
  cluster_ids: z.array(researchId).max(32), feature_hash: researchHash.nullable(), decision_input_hash: researchHash.nullable(),
  causal_input_hash: researchHash.nullable(),
  fill_input_hash: researchHash.nullable(), score_input_hash: researchHash.nullable(), cost_input_hash: researchHash.nullable(),
  input_hash: researchHash, comparable: z.boolean(), costs_complete: z.boolean(), valuation_complete: z.boolean(),
  net_equity: historicalRatioSchema.nullable(), period_return: historicalRatioSchema.nullable(),
  turnover_value: historicalRatioSchema, balances: z.array(historicalBalanceSchema).min(2).max(8),
  charges: z.array(charge).max(6), attempt_hash: researchHash,
}).strict().refine(attempt => {
  // advanceCell derives comparable from exactly these three facts, and a
  // valuation is complete exactly when it produced a net equity; a forged
  // attempt must not claim comparability (which drives cell state and
  // coverage) without them, or hide it when they are present.
  if (attempt.comparable !== (attempt.costs_complete &&
    attempt.valuation_complete && attempt.period_return !== null)) return false;
  if (attempt.valuation_complete !== (attempt.net_equity !== null)) return false;
  // advanceCell only computes a period return after costs complete
  // and the after-equity valuation succeeds, so a recorded return
  // with incomplete costs or valuation is a shape it never emits
  // (and comparability alone does not refuse it).
  if (attempt.period_return !== null &&
    !(attempt.costs_complete && attempt.valuation_complete)) return false;
  // period_return is after-equity over a positive reference minus one,
  // with after-equity itself positive, so it is always above -100%: a
  // return of -1 or below would mean the equity reached zero or less.
  if (attempt.period_return !== null &&
    (!ratioLexical(attempt.period_return) ||
      BigInt(attempt.period_return.numerator) <=
        -BigInt(attempt.period_return.denominator))) return false;
  // Paired facts are set together: the day opening and its input hash, and
  // the execution delay and its cost input. A fill requires its input
  // hash, but the converse does not hold: advanceCell sets fillHash from
  // the fill valuation pair before fill() runs, so a no_fill attempt
  // legitimately carries the hash of the fill that was attempted and
  // refused, with fill_at_ms still null.
  // advanceCell builds balances from a Map keyed by asset, charges one
  // row per kind (venue/native plus the four cost kinds), and cluster
  // ids from a sorted Set. A duplicated balance row would be counted by
  // equity() but collapsed by quantities() on the next advance, and a
  // duplicated charge kind or cluster id double-counts cost/membership.
  // Charges are the venue fee plus at most four cost kinds (the
  // failed-attempt kind replaces, never adds). Balances stay at the
  // asset cap: successive native fee assets can each join them.
  if (attempt.charges.length > 5) return false;
  if (new Set(attempt.balances.map(balance => balance.asset_id)).size !==
    attempt.balances.length) return false;
  if (new Set(attempt.charges.map(charge => charge.kind)).size !==
    attempt.charges.length) return false;
  if (!attempt.cluster_ids.every((id, index) =>
    index === 0 || attempt.cluster_ids[index - 1] < id)) return false;
  if ((attempt.day_opening_equity === null) !==
    (attempt.day_opening_input_hash === null)) return false;
  if ((attempt.actual_delay_ms === null) !==
    (attempt.cost_input_hash === null)) return false;
  if (attempt.fill_at_ms !== null && attempt.fill_input_hash === null)
    return false;
  // Costs only complete after an execution record was accepted and
  // charged (which also sets the delay and its cost input), and a
  // valuation only completes off a scoring pair: completeness
  // without that evidence is a claim advanceCell never makes.
  // Conversely, any recorded charge only comes from chargeCosts once
  // execution succeeded, so non-empty charges require costs_complete.
  if (attempt.costs_complete && attempt.actual_delay_ms === null)
    return false;
  if (attempt.charges.length > 0 && !attempt.costs_complete)
    return false;
  if (attempt.valuation_complete && attempt.score_input_hash === null)
    return false;
  // policy() only emits target or reduce after features() computed feature_hash.
  if ((attempt.action === "target" || attempt.action === "reduce") &&
    attempt.feature_hash === null)
    return false;
  // A retained fill hash needs execution evidence. The byte-limit rewrite
  // deliberately keeps this evidence while marking the attempt failed/refused.
  // The hash is set only after requireFact(before) in the target/reduce
  // branch, so it also implies decision valuation evidence, which the
  // rewrite likewise retains.
  if (attempt.fill_input_hash !== null &&
    !(((attempt.action === "target" || attempt.action === "reduce") ||
       (attempt.outcome === "failed" && attempt.action === "refuse" &&
        attempt.reason === "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED")) &&
      attempt.decision_input_hash !== null &&
      attempt.actual_delay_ms !== null && attempt.cost_input_hash !== null))
    return false;
  // causal_input_hash is the feature input when features were computed
  // and the decision valuation otherwise, and features (and any donor)
  // are only computed after that valuation succeeds.
  if (attempt.feature_hash !== null && attempt.decision_input_hash === null)
    return false;
  if (attempt.donor_at_ms !== null && attempt.feature_hash === null)
    return false;
  if ((attempt.decision_input_hash !== null ||
    attempt.feature_hash !== null) && attempt.causal_input_hash === null)
    return false;
  // chargeCosts skips the failed-attempt kind for held/filled
  // attempts and charges the native kind only on a fill, where
  // fill() also adds the venue charge.
  if (attempt.charges.some(charge =>
    (charge.kind === "failed_attempt" &&
      attempt.outcome !== "no_fill" && attempt.outcome !== "refused") ||
    ((charge.kind === "native" || charge.kind === "venue") &&
      attempt.outcome !== "filled"))) return false;
  // One attempt's charges are denominated in the base, quote or
  // that execution's native asset (cost assets are restricted to
  // those three; venue is quote, native is the native asset).
  if (new Set(attempt.charges.map(charge => charge.asset_id)).size > 3)
    return false;
  // feature_at_ms is the feature cut only when features were
  // computed; otherwise advanceCell records the decision time.
  if (attempt.feature_hash === null &&
    attempt.feature_at_ms !== attempt.decision_at_ms) return false;
  // Only the earlier-semantic-donor arm donors, and its feature
  // cut is the decision time; the earlier cut belongs to the
  // delayed-residual arm, which never donors.
  if (attempt.donor_at_ms !== null &&
    attempt.feature_at_ms !== attempt.decision_at_ms) return false;
  // causal_input_hash falls back to the decision valuation input,
  // and features only compute after that valuation succeeds, so a
  // causal hash always implies decision evidence.
  if (attempt.causal_input_hash !== null &&
    attempt.decision_input_hash === null) return false;
  // Achieved weight is read off the decision valuation and
  // cluster ids come from its resolution (and later features), so
  // either one implies decision evidence.
  if (attempt.decision_input_hash === null &&
    (attempt.achieved_base_weight_bps !== null ||
      attempt.cluster_ids.length > 0)) return false;
  // The only failed outcome is the bytes-exhausted rewrite,
  // which clears every completeness flag.
  if (attempt.outcome === "failed" &&
    (attempt.comparable || attempt.costs_complete ||
      attempt.valuation_complete)) return false;
  // policy only targets a positive weight, reduces to zero, and holds or
  // refuses with no target.
  const targetConsistent = attempt.action === "target"
    ? attempt.target_weight_bps !== null && attempt.target_weight_bps > 0
    : attempt.action === "reduce" ? attempt.target_weight_bps === 0
    : attempt.target_weight_bps === null;
  if (!targetConsistent) return false;
  if (attempt.outcome === "filled" &&
    !((attempt.action === "target" || attempt.action === "reduce") &&
      attempt.fill_at_ms !== null && attempt.actual_delay_ms !== null &&
      attempt.fill_at_ms === attempt.decision_at_ms + attempt.actual_delay_ms))
    return false;
  if (attempt.outcome === "held" &&
    !(attempt.action === "hold" && attempt.fill_at_ms === null)) return false;
  if (attempt.outcome === "no_fill" &&
    !((attempt.action === "target" || attempt.action === "reduce") &&
      attempt.fill_at_ms === null && attempt.actual_delay_ms !== null))
    return false;
  // fill_at_ms and fill_input_hash are set only once a fill is
  // attempted, which leaves the outcome filled or no_fill (the
  // byte-limit rewrite then marks it failed, retaining both); a
  // refused attempt never reached a fill and carries neither.
  if (attempt.outcome === "refused" &&
    (attempt.fill_at_ms !== null || attempt.fill_input_hash !== null))
    return false;
  // Turnover is set only by a successful fill, to |delta| at the
  // fill price with delta nonzero, so it is positive exactly for a
  // filled attempt and zero otherwise; summary turnover sums it.
  // A net equity is likewise only recorded once valuation produced
  // a positive equity. (Achieved weight has no such pairing: a
  // retained synthetic failed attempt carries achieved 0 with
  // incomplete costs, so it is deliberately not constrained here.)
  if (!ratioLexical(attempt.turnover_value) ||
    (attempt.net_equity !== null && !ratioLexical(attempt.net_equity)))
    return false;
  if (attempt.outcome === "filled"
    ? BigInt(attempt.turnover_value.numerator) <= 0n
    : BigInt(attempt.turnover_value.numerator) !== 0n) return false;
  if (attempt.net_equity !== null &&
    BigInt(attempt.net_equity.numerator) <= 0n) return false;
  // actual_delay_ms is the execution fill time minus the decision,
  // and executionAt only accepts a fill strictly after the decision
  // and no later than the score time: a zero, negative-span, or
  // past-the-horizon delay is not an execution the kernel accepted.
  if (attempt.actual_delay_ms !== null &&
    (attempt.actual_delay_ms < 1 ||
      attempt.actual_delay_ms >
        attempt.score_at_ms - attempt.decision_at_ms)) return false;
  // Registration bounds the label horizon to 2000..60000ms and the
  // semantic lookback to at most 60000ms.
  return attempt.feature_at_ms <= attempt.decision_at_ms &&
    attempt.feature_at_ms >= attempt.decision_at_ms - 60000 &&
    attempt.score_at_ms >= attempt.decision_at_ms + 2000 &&
    attempt.score_at_ms <= attempt.decision_at_ms + 60000 &&
    (attempt.donor_at_ms === null ||
      attempt.donor_at_ms < attempt.decision_at_ms) &&
    (attempt.fill_at_ms === null ||
      (attempt.fill_at_ms > attempt.decision_at_ms &&
        attempt.fill_at_ms <= attempt.score_at_ms)) &&
    attempt.risk_day === Math.floor(attempt.decision_at_ms / 86400000);
});
export type HistoricalAttempt = z.infer<typeof historicalAttemptSchema>;
export const historicalCellSchema = z.object({
  version: z.literal("spawn.historical-cell.v1"), id: researchHash, registration_hash: researchHash,
  dataset_hash: researchHash, partition: researchPartition, stress_id: stressId, arm,
  partition_input_hash: researchHash.nullable(), cursor: z.number().int().min(0).max(HISTORICAL_LIMITS.decisions),
  state: z.enum(["pending", "running", "complete", "partial", "incomparable", "failed"]), reason: reason.nullable(),
  initial_equity: historicalRatioSchema.nullable(), balances: z.array(historicalBalanceSchema).min(2).max(8),
  attempts: z.array(historicalAttemptSchema).max(HISTORICAL_LIMITS.decisions),
}).strict().refine(cell => {
  // Only states createCells/advanceCell can reach: the cursor counts the
  // attempts, whose indexes are their positions, and the cell balances are
  // the last attempt's. Terminal comparability states are decided by how
  // many attempts are comparable, so a forged "complete" cell must not
  // smuggle incomparable attempts into coverage or inference pairing.
  if (cell.cursor !== cell.attempts.length) return false;
  if (!cell.attempts.every((attempt, index) => attempt.index === index))
    return false;
  // advanceCell consumes the split decisions in schedule order (each
  // strictly after the previous plus the label horizon, itself at
  // least 2000ms in every registration), so a cell whose attempts
  // run backwards, share a decision time, or sit inside the minimum
  // label horizon of the previous decision is forged.
  if (!cell.attempts.every((attempt, index) => index === 0 ||
    attempt.decision_at_ms > cell.attempts[index - 1].decision_at_ms + 2000))
    return false;
  if (cell.attempts.length &&
    JSON.stringify(cell.balances) !==
      JSON.stringify(cell.attempts[cell.attempts.length - 1].balances))
    return false;
  // advanceCell sets a comparable attempt's period_return to its net
  // equity over the previous net equity (the initial equity for the
  // first attempt) minus one, and pairing reads that return directly:
  // a forged return that disagrees with the cell's own equity chain
  // must not parse. Cross-multiplied, so no division is introduced.
  for (const [index, attempt] of cell.attempts.entries()) {
    if (!attempt.comparable) continue;
    const previous = index ? cell.attempts[index - 1].net_equity
      : cell.initial_equity;
    if (!previous || !attempt.net_equity || !attempt.period_return ||
      !ratioLexical(previous) || !ratioLexical(attempt.net_equity) ||
      !ratioLexical(attempt.period_return) ||
      BigInt(previous.numerator) <= 0n ||
      BigInt(attempt.period_return.numerator) *
          BigInt(attempt.net_equity.denominator) *
          BigInt(previous.numerator) !==
        BigInt(attempt.period_return.denominator) *
          (BigInt(attempt.net_equity.numerator) *
            BigInt(previous.denominator) -
            BigInt(attempt.net_equity.denominator) *
              BigInt(previous.numerator)))
      return false;
  }
  // advanceCell only sets a period return when the previous attempt
  // was comparable (the chain of references breaks at the first
  // incomparable attempt), so comparable attempts form a prefix: a
  // comparable attempt after an incomparable one would re-enter
  // coverage and pairing on a reference the kernel never had.
  if (cell.attempts.some((attempt, index) => attempt.comparable &&
    index > 0 && !cell.attempts[index - 1].comparable)) return false;
  // advanceCell sets the cell's initial equity and the first
  // attempt's day opening from the same opening valuation (both stay
  // null when that valuation was unavailable), and assertCell checks
  // the equality: a cell whose initial equity disagrees with its
  // first day opening prices its first return off a different base.
  // The day opening is read from the first attempt of a risk day and
  // reused all day: attempts sharing a risk_day share its equity and
  // input hash, or the daily-risk checks price off two bases.
  for (const attempt of cell.attempts) {
    const first = cell.attempts.find(value =>
      value.risk_day === attempt.risk_day)!;
    if (JSON.stringify(attempt.day_opening_equity) !==
        JSON.stringify(first.day_opening_equity) ||
      attempt.day_opening_input_hash !== first.day_opening_input_hash)
      return false;
  }
  if (cell.attempts.length &&
    JSON.stringify(cell.initial_equity) !==
      JSON.stringify(cell.attempts[0].day_opening_equity)) return false;
  // The initial equity values the starting balances (zero base,
  // positive initial quote) at positive prices, so a recorded one is
  // positive; it stays null only when that valuation was unavailable.
  if (cell.initial_equity !== null &&
    (!ratioLexical(cell.initial_equity) ||
      BigInt(cell.initial_equity.numerator) <= 0n)) return false;
  // fill() refuses an execution inside the stress minimum delay, so
  // a filled attempt always clears its cell's stress floor.
  if (cell.attempts.some(attempt => attempt.outcome === "filled" &&
    (attempt.actual_delay_ms === null || attempt.actual_delay_ms <
      (cell.stress_id === "fee2-min-delay2000" ? 2000 : 500))))
    return false;
  const comparable = cell.attempts.filter(attempt => attempt.comparable).length;
  // Balances carry forward keyed by asset and rows are never
  // dropped: each attempt keeps every asset the previous carried.
  if (!cell.attempts.every((attempt, index) => index === 0 ||
    cell.attempts[index - 1].balances.every(balance =>
      attempt.balances.some(value => value.asset_id === balance.asset_id))))
    return false;
  // policy targets the fixed 5000 bps for every arm except
  // training-average-exposure, whose target is the frozen fit's.
  if (cell.arm !== "training-average-exposure" &&
    cell.attempts.some(attempt => attempt.action === "target" &&
      attempt.target_weight_bps !== 5000)) return false;
  // Only the earlier-semantic-donor arm selects a donor; every
  // other arm records donor_at_ms null. Non-delayed arms cut features
  // at the decision timestamp; only delayed-residual cuts earlier.
  if (cell.arm !== "earlier-semantic-donor" &&
    cell.attempts.some(attempt => attempt.donor_at_ms !== null))
    return false;
  if (cell.arm !== "delayed-residual" &&
    cell.attempts.some(attempt => attempt.feature_at_ms !== attempt.decision_at_ms))
    return false;
  if (cell.attempts.length > 1) {
    const horizon = cell.attempts[0].score_at_ms - cell.attempts[0].decision_at_ms;
    if (cell.attempts.some(attempt => attempt.score_at_ms - attempt.decision_at_ms !== horizon))
      return false;
  }
  if (cell.state === "pending")
    // createCells seeds exactly the two registration assets: zero
    // base and the positive initial quote.
    return cell.cursor === 0 && cell.reason === null &&
      cell.partition_input_hash === null && cell.initial_equity === null &&
      cell.balances.length === 2 &&
      cell.balances[0].raw === "0" &&
      /^[1-9][0-9]*$/.test(cell.balances[1].raw) &&
      cell.balances[0].asset_id !== cell.balances[1].asset_id;
  if (cell.cursor === 0 || cell.partition_input_hash === null) return false;
  if (cell.state === "running") return cell.reason === null;
  if (cell.state === "complete")
    return cell.reason === null && comparable === cell.attempts.length &&
      cell.initial_equity !== null && ratioLexical(cell.initial_equity) &&
      BigInt(cell.initial_equity.numerator) > 0n;
  if (cell.state === "partial")
    return cell.reason !== null && comparable > 0 &&
      comparable < cell.attempts.length;
  if (cell.state === "incomparable")
    return cell.reason !== null && comparable === 0;
  return cell.reason !== null &&
    cell.attempts[cell.attempts.length - 1].outcome === "failed";
});
export type HistoricalCell = z.infer<typeof historicalCellSchema>;
const fitSample = z.object({ at_ms: researchClock, attempt_hash: researchHash,
  achieved_base_weight_bps: z.number().int().min(0).max(10000).nullable(),
  outcome: historicalAttemptSchema.shape.outcome, reason }).strict();
export const historicalFitSchema = z.object({
  version: z.literal("spawn.historical-fit.v1"), registration_hash: researchHash,
  rule: z.literal("training-post-attempt-mean-base-weight.v1"), status: z.enum(["frozen", "unavailable"]),
  reason: reason.nullable(), training_input_hash: researchHash, canonical_cell_id: researchHash,
  samples: z.array(fitSample).min(1).max(HISTORICAL_LIMITS.decisions),
  target_weight_bps: z.number().int().min(0).max(10000).nullable(),
  scope: z.literal("static-training-average-not-dynamic-matching"), fit_hash: researchHash,
}).strict().refine(fit =>
  // freezeFit maps the canonical training cell's attempts in decision
  // order, and registration decisions strictly increase, so sample
  // times never go backwards; a reordered sample list is not the fit
  // the training cell produced (its mean would still match).
  fit.samples.every((sample, index) =>
    index === 0 || sample.at_ms > fit.samples[index - 1].at_ms) &&
  (fit.status === "frozen"
  // freezeFit only freezes when every training sample has an achieved
  // weight, and the target is the floor of their mean; assertFit checks
  // only the unkeyed fit_hash, so a forged frozen fit could otherwise
  // drive the training-average-exposure arm at an arbitrary target.
  ? fit.reason === null && fit.target_weight_bps !== null &&
    fit.samples.every(sample => sample.achieved_base_weight_bps !== null) &&
    fit.target_weight_bps === Math.floor(fit.samples.reduce(
      (total, sample) => total + sample.achieved_base_weight_bps!, 0) / fit.samples.length)
: fit.target_weight_bps === null &&
    fit.reason === "HISTORICAL_TRAINING_EXPOSURE_UNAVAILABLE"));
export type HistoricalFit = z.infer<typeof historicalFitSchema>;

const interval = z.object({ low: historicalRatioSchema, high: historicalRatioSchema }).strict()
  .refine(v => ratioLexical(v.low) && ratioLexical(v.high) &&
    BigInt(v.low.numerator) * BigInt(v.high.denominator) <=
    BigInt(v.high.numerator) * BigInt(v.low.denominator));
// A p-value is a probability: the kernel only ever emits
// (exceedances + 1) / (replicates + 1) and Holm adjustments capped at one.
const probability = historicalRatioSchema.refine(v => ratioLexical(v) &&
  BigInt(v.numerator) >= 0n && BigInt(v.numerator) <= BigInt(v.denominator));
const contrastResult = z.object({ id: researchId, status: z.enum(["descriptive", "unavailable"]), reason: reason.nullable(),
  pair_hash: researchHash, observations: z.number().int().min(0).max(64), blocks: z.number().int().min(0).max(64),
  clusters: z.number().int().min(0).max(64), observed_mean: historicalRatioSchema.nullable(),
  block_percentile: interval.nullable(), block_basic: interval.nullable(),
  cluster_percentile: interval.nullable(), cluster_basic: interval.nullable(), conservative_union: interval.nullable(),
  block_p: probability.nullable(), cluster_p: probability.nullable(),
  conservative_p: probability.nullable(), holm_adjusted_p: probability.nullable(),
  inference_qualification: z.literal("unavailable"), economic_claim: z.literal("unavailable") }).strict();
export type HistoricalContrastResult = z.infer<typeof contrastResult>;
const tails = z.object({ lower: z.array(historicalRatioSchema).max(52), upper: z.array(historicalRatioSchema).max(52),
  exceedances: z.number().int().min(0).max(1999) }).strict();
type HistoricalTails = z.infer<typeof tails>;
const ratioAtMost = (a: { numerator: string; denominator: string },
  b: { numerator: string; denominator: string }) =>
  ratioLexical(a) && ratioLexical(b) &&
  BigInt(a.numerator) * BigInt(b.denominator) <= BigInt(b.numerator) * BigInt(a.denominator);
// retainReplicate inserts every replicate into both tails (capped at the
// tail size, kept sorted) and counts at most one exceedance per replicate.
const sharedRanksConsistent = (tail: HistoricalTails, replicate: number) => {
  const shared = 2 * Math.min(replicate, HISTORICAL_LIMITS.tail_size) -
    replicate;
  if (shared > 0 &&
    JSON.stringify(tail.lower.slice(tail.lower.length - shared)) !==
      JSON.stringify(tail.upper.slice(0, shared))) return false;
  return replicate < 2 * HISTORICAL_LIMITS.tail_size ||
    ratioAtMost(tail.lower[tail.lower.length - 1], tail.upper[0]);
};
const tailConsistent = (tail: HistoricalTails, replicate: number) =>
  tail.lower.length === Math.min(replicate, HISTORICAL_LIMITS.tail_size) &&
  tail.upper.length === Math.min(replicate, HISTORICAL_LIMITS.tail_size) &&
  tail.exceedances <= replicate &&
  tail.lower.every((value, index) => index === 0 || ratioAtMost(tail.lower[index - 1], value)) &&
  tail.upper.every((value, index) => index === 0 || ratioAtMost(tail.upper[index - 1], value)) &&
  // retainReplicate inserts every replicate into both tails, so the
  // smallest and largest retained replicates are two windows over one
  // sorted sample: they share their overlapping ranks exactly (all of
  // them until the cap bites, then a shrinking middle overlap), and
  // once twice the cap have been retained the windows can at most
  // touch. A serialized inference whose tails disagree on the shared
  // ranks is not a resampling state the kernel reached, and
  // finishContrast would read order statistics off it. (Exceedances
  // count sampled >= 2 * observed, but the current contrast's
  // observed mean is not in this schema, so no exceedance bound
  // beyond the replicate count is checkable here.)
  sharedRanksConsistent(tail, replicate);
// finishContrast fills every interval and p-value; unavailableContrast
// nulls them all. Holm adjustment is applied only at the terminal state.
type Ratio = { numerator: string; denominator: string };
// The ratio refinements are continuable, so this refinement can run on
// operands the ratio schema already refused (a zero or negative
// denominator, say): guard the arithmetic so an invalid ratio is a
// validation failure, never a thrown RangeError from safeParse.
const validRatio = ratioLexical;
// intervals() reflects the percentile interval around the observed
// mean for the basic interval: basic = [2*observed - percentile.high,
// 2*observed - percentile.low], exactly, in rational arithmetic.
const basicReflects = (percentile: { low: Ratio; high: Ratio },
  basic: { low: Ratio; high: Ratio }, observed: Ratio) => {
  if (![percentile.low, percentile.high, basic.low, basic.high, observed]
    .every(validRatio)) return false;
  const sumsToTwiceObserved = (a: Ratio, b: Ratio) =>
    (BigInt(a.numerator) * BigInt(b.denominator) +
      BigInt(b.numerator) * BigInt(a.denominator)) *
        BigInt(observed.denominator) ===
      2n * BigInt(observed.numerator) * BigInt(a.denominator) *
        BigInt(b.denominator);
  return sumsToTwiceObserved(basic.low, percentile.high) &&
    sumsToTwiceObserved(basic.high, percentile.low);
};
// intervals() emits p = (exceedances + 1) / (replicates + 1), the
// conservative p is the max of two such values, and Holm adjustment
// only multiplies such a p by an integer and caps at one: every
// emitted p is a positive multiple of 1/2000.
const onPGrid = (p: Ratio) => validRatio(p) &&
  BigInt(p.numerator) > 0n &&
  (BigInt(p.numerator) * BigInt(HISTORICAL_LIMITS.replicates + 1)) %
    BigInt(p.denominator) === 0n;
const ratioEqual = (a: { numerator: string; denominator: string },
  b: { numerator: string; denominator: string }) =>
  ratioAtMost(a, b) && ratioAtMost(b, a);
// holm() sorts the conservative p-values (unavailable counting as
// one), multiplies the i-th smallest by the remaining family size,
// caps at one and takes the running maximum; descriptive results
// carry exactly that adjusted value and unavailable results none.
// summarize trusts a terminal inference's holm_adjusted_p against the
// mechanical-success threshold, so a forged adjustment below the
// conservative p it adjusts must not parse.
const holmConsistent = (results: HistoricalContrastResult[]) => {
  const pOf = (result: HistoricalContrastResult): Ratio =>
    result.conservative_p ?? { numerator: "1", denominator: "1" };
  if (!results.every(result => validRatio(pOf(result)) &&
    (result.holm_adjusted_p === null || validRatio(result.holm_adjusted_p))))
    return false;
  const sorted = results.map((result, index) => ({ index, p: pOf(result) }))
    .sort((a, b) => {
      const left = BigInt(a.p.numerator) * BigInt(b.p.denominator);
      const right = BigInt(b.p.numerator) * BigInt(a.p.denominator);
      return left < right ? -1 : left > right ? 1 : a.index - b.index;
    });
  let running: Ratio = { numerator: "0", denominator: "1" };
  const adjusted = new Map<number, Ratio>();
  sorted.forEach((entry, rank) => {
    const scaled: Ratio = {
      numerator: (BigInt(entry.p.numerator) *
        BigInt(HISTORICAL_FAMILY.length - rank)).toString(),
      denominator: entry.p.denominator,
    };
    const capped = ratioAtMost(scaled, { numerator: "1", denominator: "1" })
      ? scaled : { numerator: "1", denominator: "1" };
    running = ratioAtMost(running, capped) ? capped : running;
    adjusted.set(entry.index, running);
  });
  return results.every((result, index) => result.status !== "descriptive" ||
    (result.holm_adjusted_p !== null &&
      ratioAtMost(result.holm_adjusted_p, adjusted.get(index)!) &&
      ratioAtMost(adjusted.get(index)!, result.holm_adjusted_p)));
};
const resultConsistent = (result: HistoricalContrastResult, terminal: boolean) => {
  const statistics = [result.block_percentile, result.block_basic, result.cluster_percentile,
    result.cluster_basic, result.conservative_union, result.block_p, result.cluster_p,
    result.conservative_p];
  // finishContrast/unavailableContrast read counts and observed_mean off
  // the same pairing: no pairing means zero counts and a null mean, a
  // pairing means positive counts bounded by the observations. A
  // descriptive result additionally ran only with at least the frozen
  // 20 blocks and 20 clusters, and its conservative p/union are the
  // max/min-max of the block and cluster statistics.
  const countsConsistent =
    result.blocks <= result.observations &&
    // Blocks chunk observations at the registered block size,
    // capped at 32 decisions in every registration.
    result.observations <= 32 * result.blocks &&
    result.clusters <= result.observations &&
    (result.observations === 0) === (result.observed_mean === null) &&
    (result.observations === 0) === (result.blocks === 0) &&
    (result.observations === 0) === (result.clusters === 0);
  if (!countsConsistent) return false;
  if (result.status !== "descriptive")
    return result.reason !== null && statistics.every(value => value === null) &&
      result.holm_adjusted_p === null;
  if (result.reason !== null || statistics.some(value => value === null) ||
    result.observed_mean === null || result.blocks < 20 ||
    result.clusters < 20 ||
    (terminal ? result.holm_adjusted_p === null
      : result.holm_adjusted_p !== null)) return false;
  if (!basicReflects(result.block_percentile!, result.block_basic!,
      result.observed_mean) ||
    !basicReflects(result.cluster_percentile!, result.cluster_basic!,
      result.observed_mean) ||
    !onPGrid(result.block_p!) || !onPGrid(result.cluster_p!) ||
    !onPGrid(result.conservative_p!) ||
    (terminal && !onPGrid(result.holm_adjusted_p!))) return false;
  const intervals = [result.block_percentile!, result.block_basic!,
    result.cluster_percentile!, result.cluster_basic!];
  const conservativeP = ratioAtMost(result.block_p!, result.cluster_p!)
    ? result.cluster_p! : result.block_p!;
  return ratioEqual(result.conservative_p!, conservativeP) &&
    intervals.every(interval =>
      ratioAtMost(result.conservative_union!.low, interval.low) &&
      ratioAtMost(interval.high, result.conservative_union!.high)) &&
    intervals.some(interval =>
      ratioEqual(result.conservative_union!.low, interval.low)) &&
    intervals.some(interval =>
      ratioEqual(result.conservative_union!.high, interval.high));
};
export const historicalInferenceSchema = z.object({
  version: z.literal("spawn.historical-inference.v1"), registration_hash: researchHash,
  cells_hash: researchHash, state: z.enum(["pending", "running", "complete", "unavailable"]),
  contrast_index: z.number().int().min(0).max(10), replicate: z.number().int().min(0).max(1999),
  rng_state: z.number().int().min(1).max(0xffffffff), block: tails, cluster: tails,
  results: z.array(contrastResult).max(10), reason: reason.nullable(),
  qualification: z.literal("synthetic_descriptive_only"), inference_qualification: z.literal("unavailable"),
  economic_claim: z.literal("unavailable"), live_execution_available: z.literal(false),
}).strict().refine(value => {
  // Only states createInference/advanceInference can reach: summarize
  // trusts a terminal inference's results for mechanical_success without
  // re-checking contrast order or result status, so a forged "complete"
  // inference must not smuggle unavailable results with passing statistics.
  if (value.contrast_index !== value.results.length) return false;
  if (!value.results.every((result, index) => result.id === HISTORICAL_FAMILY[index]))
    return false;
  // Every contrast pairs the same final-split decisions at the same
  // block size, so results that read a pairing agree on the
  // observation and block counts (unpaired results report zero).
  const paired = value.results.filter(result => result.observations > 0);
  const firstPaired = paired[0];
  if (firstPaired && !paired.every(result =>
    result.observations === firstPaired.observations &&
    result.blocks === firstPaired.blocks)) return false;
  const terminal = value.state === "complete" || value.state === "unavailable";
  if (!value.results.every(result => resultConsistent(result, terminal))) return false;
  if (terminal && !holmConsistent(value.results)) return false;
  if (!tailConsistent(value.block, value.replicate) ||
    !tailConsistent(value.cluster, value.replicate)) return false;
  if (value.state === "pending")
    return value.contrast_index === 0 && value.replicate === 0 && value.reason === null;
  if (value.state === "running")
    return (value.contrast_index > 0 || value.replicate > 0) &&
      value.contrast_index < HISTORICAL_FAMILY.length &&
      value.replicate < HISTORICAL_LIMITS.replicates && value.reason === null;
  if (value.state === "complete")
    return value.contrast_index === HISTORICAL_FAMILY.length && value.replicate === 0 &&
      value.reason === null && value.results.every(result => result.status === "descriptive");
  return value.contrast_index === HISTORICAL_FAMILY.length && value.replicate === 0 &&
    value.reason === "HISTORICAL_COMPLETE_FAMILY_UNAVAILABLE" &&
    value.results.some(result => result.status === "unavailable");
});
export type HistoricalInference = z.infer<typeof historicalInferenceSchema>;

export const historicalReportSchema = z.object({
  version: z.literal("spawn.historical-report.v1"), registration_hash: researchHash, dataset_hash: researchHash,
  qualification: researchQualificationSchema, cells_hash: researchHash, fit_hash: researchHash,
  inference_hash: researchHash, family_complete: z.boolean(), mechanical_success: z.boolean(),
  cells: z.array(z.object({ id: researchHash, partition: researchPartition, stress_id: stressId, arm,
    state: historicalCellSchema.shape.state, reason: reason.nullable(), attempts: z.number().int().min(0).max(64),
    filled: z.number().int().min(0).max(64), no_fills: z.number().int().min(0).max(64),
    refused: z.number().int().min(0).max(64), failed: z.number().int().min(0).max(64),
    coverage_bps: z.number().int().min(0).max(10000), initial_equity: historicalRatioSchema.nullable(),
    net_equity: historicalRatioSchema.nullable(), net_return: historicalRatioSchema.nullable(),
    maximum_drawdown: historicalRatioSchema.nullable(), turnover_value: historicalRatioSchema,
    final_exposures: z.array(historicalBalanceSchema).min(2).max(8),
    aggregate_charges: z.array(charge).max(48), mean_base_weight_bps: z.number().int().min(0).max(10000).nullable(),
    target_mismatch_bps: z.number().int().min(-10000).max(10000).nullable(),
    timing: z.array(z.object({ decision_at_ms: researchClock, actual_delay_ms: z.number().int().nonnegative().nullable(),
      outcome: historicalAttemptSchema.shape.outcome, reason, input_hash: researchHash }).strict()).max(64),
    attempts_hash: researchHash, partition_input_hash: researchHash.nullable(),
  }).strict().refine(summary => {
    // summarizeCell counts outcomes from the attempts themselves, so the
    // four named outcomes can never outnumber the attempts (the rest are
    // held); a complete summary always carries its equities and
    // drawdown, drawdown is a fraction of peak equity, aggregate charges
    // are one sorted row per kind+asset, final exposures name each asset
    // once, and a non-training arm's mismatch is against the fixed
    // 5000 bps target. A forged summary must not inflate coverage counts
    // or hide a complete cell's equities.
    const chargeKeys = summary.aggregate_charges.map(
      charge => `${charge.kind}:${charge.asset_id}`);
    // summarizeCell asserts a terminal cell before summarizing, so a
    // pending/running summary is a shape no report cell can carry.
    if (summary.state === "pending" || summary.state === "running")
      return false;
    // summarizeCell coverage counts only comparable filled/held attempts
    // over the planned decisions (planned >= attempts), so coverage can
    // never outrun the filled+held share of the attempts themselves: a
    // summary with a no_fill/refused/failed attempt claiming full
    // coverage would otherwise earn family_complete in the report refine.
    const held = summary.attempts - summary.filled - summary.no_fills -
      summary.refused - summary.failed;
    // summarizeCell maps timing from the attempts themselves (one row
    // per attempt, in decision order, outcome counts read off them),
    // and only a complete cell carries net equity/return/drawdown,
    // with net_return exactly net_equity / initial_equity - 1.
    const timingCounts = (outcome: string) =>
      summary.timing.filter(row => row.outcome === outcome).length;
    // A complete cell's equities are positive (summarizeCell only
    // completes on positive initial equity, and the last attempt's net
    // equity is positive); without that the cross-multiplied identity
    // is vacuous at zero initial equity and pins no return at all.
    const netReturnExact = summary.state !== "complete" ||
      (summary.net_return !== null && summary.net_equity !== null &&
        summary.initial_equity !== null &&
        ratioLexical(summary.initial_equity) &&
        ratioLexical(summary.net_equity) && ratioLexical(summary.net_return) &&
        BigInt(summary.initial_equity.numerator) > 0n &&
        BigInt(summary.net_equity.numerator) > 0n &&
        BigInt(summary.net_return.numerator) *
            BigInt(summary.net_equity.denominator) *
            BigInt(summary.initial_equity.numerator) ===
          BigInt(summary.net_return.denominator) *
            (BigInt(summary.net_equity.numerator) *
              BigInt(summary.initial_equity.denominator) -
              BigInt(summary.net_equity.denominator) *
                BigInt(summary.initial_equity.numerator)));
    return summary.attempts >= 1 &&
      (summary.initial_equity === null ||
        (ratioLexical(summary.initial_equity) &&
          BigInt(summary.initial_equity.numerator) > 0n)) &&
      // Only a pending cell has no partition input hash, and summaries
      // are terminal: advanceCell sets it on the first advance.
      summary.partition_input_hash !== null &&
      // Coverage counts comparable filled/held attempts: none are
      // comparable in an incomparable cell, and a partial cell
      // finished with at least one incomparable attempt.
      (summary.state !== "incomparable" || summary.coverage_bps === 0) &&
      (summary.state !== "partial" || summary.coverage_bps < 10000) &&
      // Timing copies the attempts: a fill clears the stress minimum
      // delay (500ms fee1, 2000ms fee2) and no_fill keeps its delay.
      summary.timing.every(row =>
        (row.outcome !== "filled" ||
          (row.actual_delay_ms !== null && row.actual_delay_ms >=
            (summary.stress_id === "fee2-min-delay2000" ? 2000 : 500))) &&
        (row.outcome !== "no_fill" || row.actual_delay_ms !== null)) &&
      // Aggregate charges count at most one venue fee row (always on quote)
      // and sum attempt charges: native/venue only from fills, failed-attempt
      // only from no_fill/refused.
      summary.aggregate_charges.filter(charge => charge.kind === "venue").length <= 1 &&
      (summary.state !== "failed" ||
        (summary.mean_base_weight_bps === null && summary.failed >= 1)) &&
      // Aggregate charges sum attempt charges: native/venue only
      // from fills, failed-attempt only from no_fill/refused.
      summary.aggregate_charges.every(charge =>
        ((charge.kind !== "native" && charge.kind !== "venue") ||
          summary.filled > 0) &&
        (charge.kind !== "failed_attempt" ||
          summary.no_fills + summary.refused > 0)) &&
      summary.coverage_bps * Math.max(summary.attempts, 1) <=
        (summary.filled + Math.max(held, 0)) * 10000 &&
      summary.timing.length === summary.attempts &&
      summary.timing.every((row, index) =>
        index === 0 || row.decision_at_ms >
          summary.timing[index - 1].decision_at_ms) &&
      summary.filled === timingCounts("filled") &&
      summary.no_fills === timingCounts("no_fill") &&
      summary.refused === timingCounts("refused") &&
      summary.failed === timingCounts("failed") &&
      netReturnExact &&
      (summary.state === "complete" ||
        (summary.net_equity === null && summary.net_return === null &&
          summary.maximum_drawdown === null && summary.reason !== null)) &&
      summary.filled + summary.no_fills + summary.refused +
        summary.failed <= summary.attempts &&
      (summary.state !== "complete" || (summary.reason === null &&
        summary.initial_equity !== null && summary.net_equity !== null &&
        summary.maximum_drawdown !== null)) &&
      (summary.maximum_drawdown === null ||
        (ratioLexical(summary.maximum_drawdown) &&
          BigInt(summary.maximum_drawdown.numerator) >= 0n &&
          BigInt(summary.maximum_drawdown.numerator) <=
            BigInt(summary.maximum_drawdown.denominator))) &&
      new Set(summary.final_exposures.map(balance => balance.asset_id)).size ===
        summary.final_exposures.length &&
      chargeKeys.every((key, index) =>
        index === 0 || chargeKeys[index - 1] < key) &&
      // Turnover is the sum of attempt turnovers, each the value of a
      // fill or zero: a negative total is a summary no cell produced.
      !summary.turnover_value.numerator.startsWith("-") &&
      (summary.mean_base_weight_bps !== null ||
        summary.target_mismatch_bps === null) &&
      // The mismatch is the mean weight minus a target weight in
      // 0..10000 bps (the fixed 5000 or the frozen fit target), so
      // it can neither exceed the mean nor fall more than 10000
      // below it; the training-average arm was otherwise unbounded.
      (summary.mean_base_weight_bps === null ||
        summary.target_mismatch_bps === null ||
        (summary.target_mismatch_bps <= summary.mean_base_weight_bps &&
          summary.target_mismatch_bps >=
            summary.mean_base_weight_bps - 10000)) &&
      (summary.arm === "training-average-exposure" ||
        summary.mean_base_weight_bps === null ||
        summary.target_mismatch_bps ===
          summary.mean_base_weight_bps - 5000);
  })).min(1).max(HISTORICAL_LIMITS.cells),
  inference: historicalInferenceSchema, economic_claim: z.literal("unavailable"),
  live_execution_available: z.literal(false), stress_attribution: z.literal("coupled-fee-and-minimum-delay-not-factorial"),
  exposure_comparator: z.literal("static-training-average-not-dynamic-matching"),
}).strict().refine(report => {
  // summarize derives both verdicts from the cells and inference it
  // embeds: family_complete needs a complete inference over the full
  // 36-cell family at full coverage, and mechanical_success additionally
  // needs every contrast to pass and the treatment to beat every final
  // control on drawdown and net equity. A serialized report must not
  // assert either verdict its own contents do not earn.
  const family = new Set(report.cells.map(cell =>
    `${cell.partition}:${cell.stress_id}:${cell.arm}`));
  if (report.cells.length !== 36 || family.size !== 36) return false;
  // Finished (complete/partial/incomparable) cells ran every
  // planned decision of their split, so same-partition finished
  // summaries share the planned attempt count, partition_input_hash,
  // initial_equity, and scheduled decision timestamps.
  for (const partition of ["train", "calibration", "final"]) {
    const finished = report.cells.filter(cell =>
      cell.partition === partition && cell.state !== "failed");
    if (finished.length > 1) {
      const ref = finished[0];
      const refInitial = JSON.stringify(ref.initial_equity);
      const refTimes = JSON.stringify(ref.timing.map(row => row.decision_at_ms));
      if (finished.some(cell =>
        cell.attempts !== ref.attempts ||
        cell.partition_input_hash !== ref.partition_input_hash ||
        JSON.stringify(cell.initial_equity) !== refInitial ||
        JSON.stringify(cell.timing.map(row => row.decision_at_ms)) !== refTimes))
        return false;
    }
  }
  const familyComplete = report.inference.state === "complete" &&
    report.cells.every(cell => cell.state === "complete" &&
      cell.coverage_bps >= 10000);
  if (report.family_complete !== familyComplete) return false;
  const atMost = ratioAtMost;
  const greater = (a: Ratio, b: Ratio) =>
    ratioLexical(a) && ratioLexical(b) && !atMost(a, b);
  const contrastIds = new Set(report.inference.results.map(result => result.id));
  const statisticsPass =
    report.inference.results.length === HISTORICAL_FAMILY.length &&
    contrastIds.size === HISTORICAL_FAMILY.length &&
    report.inference.results.every(result => HISTORICAL_FAMILY.includes(result.id)) &&
    report.inference.results.every(result =>
      result.conservative_union !== null && result.holm_adjusted_p !== null &&
      greater(result.conservative_union.low,
        { numerator: "1", denominator: "10000" }) &&
      atMost(result.holm_adjusted_p, { numerator: "1", denominator: "20" }));
  const drawdownPass = HISTORICAL_STRESSES.every(stress => {
    const selected = report.cells.filter(cell =>
      cell.partition === "final" && cell.stress_id === stress.id);
    const treatment = selected.find(cell => cell.arm === "sentiment-flow");
    return treatment !== undefined && treatment.maximum_drawdown !== null &&
      treatment.net_equity !== null && selected.every(cell =>
        cell.maximum_drawdown !== null && cell.net_equity !== null &&
        atMost(treatment.maximum_drawdown!, cell.maximum_drawdown) &&
        (cell.arm === "sentiment-flow" ||
          greater(treatment.net_equity!, cell.net_equity)));
  });
  return report.mechanical_success ===
    (familyComplete && statisticsPass && drawdownPass);
});
export type HistoricalReport = z.infer<typeof historicalReportSchema>;
export const historicalCellSummarySchema = historicalReportSchema.shape.cells.element;
export type HistoricalCellSummary = z.infer<typeof historicalCellSummarySchema>;

export function sourceManifestHash(dataset: ResearchDataset): string {
  return hash({ corpus_id: dataset.corpus_id, producer_policy_hash: dataset.producer_policy_hash,
    partitions: dataset.partitions, source_event_ids: dataset.source_event_ids, assets: dataset.assets });
}

export function fixtureHistoricalRegistration(dataset: ResearchDataset): HistoricalRegistration {
  return historicalRegistrationSchema.parse({
    version: "spawn.historical-registration.v1", implementation_version: HISTORICAL_IMPLEMENTATION,
    dataset_id: dataset.id, dataset_hash: dataset.manifest_hash, allocation_id: dataset.allocation_id,
    dataset_version: "trusted_fixture_dataset_v1", normalizer_version: "trusted_fixture_normalizer_v1",
    assets: dataset.assets, source_manifest_hash: sourceManifestHash(dataset), fixed_register_hash: hash(FIXED_REGISTER),
    partition_record_counts: dataset.partitions.map(part => part.record_hashes.length),
    arms: HISTORICAL_ARMS, stresses: HISTORICAL_STRESSES,
    splits: dataset.intervals.map((v, i) => ({ partition: ["train", "calibration", "final"][i], ...v,
      decisions: [0, 10000, 20000, 30000].map(offset => v.start_ms + offset) })),
    estimator: "fixed-trailing-arithmetic-mean.v1", trailing_offsets_ms: [1000, 2000], mark_max_age_ms: 60000,
    max_leg_skew_ms: 1000, label_horizon_ms: 2000, purge_ms: 2000, embargo_ms: 2000, semantic_delay_ms: 1000,
    initial_quote_raw: "100000000", valuation_currency: "fixture-usd",
    execution_rule: "explicit-depth-price-fees-and-fill-time.v1",
    cost_rule: "all-attempt-data-model-operating;failed-on-refusal-no-fill;native-on-fill.v1",
    fit_rule: "training-post-attempt-mean-base-weight.v1", donor_rule: "strictly-earlier-in-split-semantic-cluster-hash.v1",
    risk_day_rule: "UTC-day-first-scheduled-decision-pre-cost-equity.v1",
    shuffle_seed: 1729, risk: HISTORICAL_FIXED_RISK, success: HISTORICAL_FIXED_SUCCESS,
    inference: { method: "paired-block-and-whole-cluster.v1", seed: 271828, replicates: 1999,
      minimum_blocks: 20, minimum_clusters: 20, chronological_block_decisions: 2,
      dependence: "declared-fixture-stationary-blocks-exchangeable-clusters", qualification: "unqualified_fixture",
      alpha: "0.05", quantile: "floor-p-times-n-minus-one", centering: "resampled-mean-minus-observed-mean",
      intervals: "union-of-percentile-and-basic-over-both-methods", p_value: "one-plus-null-centered-exceedances-over-2000",
      correction: "Holm-complete-family", family: HISTORICAL_FAMILY },
  });
}
