import { z } from "zod";
import { DEFAULT_AUTONOMOUS_MANDATE } from "../autonomous-contracts";
import {
  registrationObjectSchema,
  VERSION as A5,
  digest,
  compareCodeUnits,
  validate,
  hasVisibleText,
  selected,
  pair,
  add,
  div,
  mul,
  fail,
  derive,
  type Dataset,
  type Registration,
  type Rational,
  type Record,
} from "./domain";
export const CONTROLS_VERSION = "causal-controls.v2";
export const controlsRegistrationSchema = registrationObjectSchema
  .omit({ implementation_version: true, arms: true, fitting: true })
  .extend({
    implementation_version: z.literal(CONTROLS_VERSION),
    fitting: z.enum(["none", "training-only-static-exposure.v1"]),
    family: z.enum([
      "price-residual-controls.v1",
      "causal-shuffle-controls.v1",
      "training-matched-controls.v1",
    ]),
    arms: z.union([
      z.tuple([
        z.literal("sentiment-flow"),
        z.literal("price-flow-only"),
        z.literal("quote-residual"),
        z.literal("delayed-residual"),
      ]),
      z.tuple([
        z.literal("sentiment-flow"),
        z.literal("price-flow-only"),
        z.literal("quote-residual"),
        z.literal("causal-shuffled-sentiment"),
      ]),
      z.tuple([
        z.literal("sentiment-flow"),
        z.literal("price-flow-only"),
        z.literal("quote-residual"),
        z.literal("matched-exposure"),
      ]),
    ]),
    shuffle_seed: z.literal(1729),
    donor_rule: z.literal("strictly-earlier-in-split-semantic-cluster-hash.v1"),
    fixed_register_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
  .refine((r) => {
    // validateControls refuses a family whose fourth arm is another
    // family's control, a training-matched family without the training
    // fitting (or the fitting under any other family), and a register
    // hash that is not the fixed register's; the schema boundary must
    // refuse the same contradictions in a serialized registration.
    const familyArm = {
      "price-residual-controls.v1": "delayed-residual",
      "causal-shuffle-controls.v1": "causal-shuffled-sentiment",
      "training-matched-controls.v1": "matched-exposure",
    } as const;
    return (
      familyArm[r.family] === r.arms[3] &&
      (r.family === "training-matched-controls.v1") ===
        (r.fitting === "training-only-static-exposure.v1") &&
      r.fixed_register_hash === digest(FIXED_REGISTER)
    );
  });
export type ControlsRegistration = z.infer<typeof controlsRegistrationSchema>;
export type ControlsArm = ControlsRegistration["arms"][number];
export function a5Registration(r: ControlsRegistration): Registration {
  const {
    family: _family,
    shuffle_seed: _seed,
    donor_rule: _rule,
    fixed_register_hash: _register,
    ...base
  } = r;
  return {
    ...base,
    implementation_version: A5,
    fitting: "none",
    arms: [
      "sentiment-flow",
      "quote-residual",
      "remove-corroboration",
      "delayed-signal",
    ],
  };
}
export function validateControls(d: Dataset, r: ControlsRegistration) {
  validate(d, a5Registration(r));
  // declared permission must name something visible, not blank rendering
  if (!hasVisibleText(d.permissions)) fail("DECLARED_PERMISSION_REQUIRED");
  if (
    d.records.some(
      (v) =>
        v.kind === "evidence" &&
        !FIXED_REGISTER.source_universe.some((source) => source === v.source),
    )
  )
    fail("SOURCE_UNIVERSE_MISMATCH");
  const familyArm = {
    "price-residual-controls.v1": "delayed-residual",
    "causal-shuffle-controls.v1": "causal-shuffled-sentiment",
    "training-matched-controls.v1": "matched-exposure",
  };
  if (
    familyArm[r.family] !== r.arms[3] ||
    (r.family === "training-matched-controls.v1") !==
      (r.fitting === "training-only-static-exposure.v1")
  )
    fail("EXPERIMENT_FAMILY_MISMATCH");
  if (r.fixed_register_hash !== digest(FIXED_REGISTER))
    fail("FIXED_REGISTER_MISMATCH");
  const records = d.records.length,
    evidence = d.records.filter((v) => v.kind === "evidence").length;
  const workPerDerivation =
    records * (r.trailing_offsets_ms.length + 1) +
    records * records +
    2 * evidence * records;
  const work =
    workPerDerivation *
    r.splits.reduce((n, s) => n + s.decisions.length, 0) *
    r.arms.length *
    r.stress.length *
    4;
  if (work > 20000000) fail("DERIVATION_WORK_LIMIT");
}
export const FIXED_REGISTER = Object.freeze({
  source_universe: Object.freeze(["source-0", "source-1", "source-2"] as const),
  instrument_universe: "exact-dataset-asset-tuple; no ticker substitution",
  sentiment_flow: Object.freeze({
    entry_sentiment_bps: 4000,
    entry_flow_bps: 2000,
    independent_sources: 3,
    liquidity_bps: 6000,
    exit_sentiment_bps: -3000,
    exit_flow_below: 0,
  } as const),
  price_flow: Object.freeze({
    entry_residual_at_most_bps: -150,
    entry_flow_bps: 2000,
    liquidity_bps: 6000,
    exit_residual_bps: 200,
    exit_flow_below: 0,
  } as const),
  quote_residual: Object.freeze({
    entry_residual_at_most_bps: -150,
    entry_flow_bps: 0,
    liquidity_bps: 6000,
    exit_residual_bps: 200,
  } as const),
  risk: Object.freeze({
    ...DEFAULT_AUTONOMOUS_MANDATE,
    decision_mode: "rules",
    simulation_latency_ms: Object.freeze([500, 2000] as const),
    max_events: 64,
    max_data_reads: 256,
    max_operating_cost_usdc_micros: "1000000000",
  } as const),
  costs:
    "dataset conditions; base/doubled trading and execution fees; 500/2000ms execution delay; operating costs deducted separately",
  success_criteria:
    "sentiment must exceed all complete controls in final-test after-trading-and-operating-cost equity without worse drawdown; otherwise inconclusive/rejected; synthetic fixtures never qualify economics",
  uncertainty:
    "planned event-cluster and chronological time-block resampling; unavailable for authored small samples; no intervals or p-values computed",
  multiple_testing:
    "planned Holm family correction over registered final-test contrasts; unavailable until valid cluster/time-block inference exists",
  fitting:
    "no strategy threshold fitting; only registered TRAINING-only static-exposure fitting; no final-holdout tuning",
  matched_exposure:
    "training-post-attempt-mean-base-weight.v1: canonical sentiment-flow fee1-delay500 TRAINING; all attempts; settled balances valued at decision marks; arithmetic mean integer bps; freeze before calibration/test; static engine target; report signed mismatch",
  matched_exposure_scope:
    "training-average static allocation comparator; not exact retrospective or per-trade dynamic exposure matching",
} as const);
export function splitAt(r: ControlsRegistration, at: number) {
  const split = r.splits.find((s) => at >= s.start_ms && at < s.end_ms);
  if (!split) fail("SIGNAL_OUTSIDE_PARTITION");
  return split;
}
function assertSupport(r: ControlsRegistration, at: number, records: Record[]) {
  const split = splitAt(r, at);
  if (
    records.some(
      (v) =>
        (v.kind === "mark" || v.kind === "flow" || v.kind === "evidence") &&
        (v.event_at_ms < split.start_ms || v.available_at_ms < split.start_ms),
    )
  )
    fail("SIGNAL_SUPPORT_OUTSIDE_PARTITION");
}
/** A separate market projection: evidence direction, source count and semantic refusals are never read. */
export function deriveMarket(d: Dataset, r: ControlsRegistration, at: number) {
  const base = a5Registration(r),
    split = splitAt(r, at);
  if (r.trailing_offsets_ms.some((offset) => at - offset < split.start_ms))
    fail("TRAILING_SAMPLE_OUTSIDE_PARTITION");
  const current = pair(d, base, at),
    past = r.trailing_offsets_ms.map((offset) => pair(d, base, at - offset));
  const flows = selected(d, at).filter(
    (v): v is Extract<Record, { kind: "flow" }> =>
      v.kind === "flow" && digest(v.asset) === digest(d.assets[0]),
  );
  if (flows.length !== 1) fail("FLOW_UNAVAILABLE_OR_AMBIGUOUS");
  const f = flows[0];
  const inputs = [
    ...new Map(
      [...current.inputs, ...past.flatMap((v) => v.inputs), f].map((v) => [
        v.id,
        v,
      ]),
    ).values(),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  assertSupport(r, at, inputs);
  let mean: Rational = { numerator: "0", denominator: "1" };
  for (const sample of past) mean = add(mean, sample.ratio);
  mean = div(mean, { numerator: String(past.length), denominator: "1" });
  const residual = mul(
    add(div(current.ratio, mean), { numerator: "-1", denominator: "1" }),
    { numerator: "10000", denominator: "1" },
  );
  const projected = BigInt(residual.numerator) / BigInt(residual.denominator);
  if (projected < -10000n || projected > 10000n)
    fail("RESIDUAL_PROJECTION_UNAVAILABLE");
  const features = {
    sentiment_bps: 0,
    independent_sources: 0,
    flow_bps: f.flow_bps,
    liquidity_bps: f.liquidity_bps,
    residual_exact_bps: residual,
    residual_bps: Number(projected),
    trailing_mean_ratio: mean,
    pair_ratio: current.ratio,
    refusal: null,
  };
  return {
    at_ms: at,
    feature_hash: digest({
      version: CONTROLS_VERSION,
      at,
      assets: d.assets,
      parameters: {
        offsets: r.trailing_offsets_ms,
        age: r.mark_max_age_ms,
        skew: r.max_leg_skew_ms,
        split: {
          name: split.name,
          start_ms: split.start_ms,
          end_ms: split.end_ms,
        },
      },
      inputs,
      features,
    }),
    features,
    input_ids: inputs.map((v) => v.id),
    marks: current.marks,
    data_cost_usdc_micros: f.data_cost_usdc_micros,
  };
}
export function deriveSemantic(
  d: Dataset,
  r: ControlsRegistration,
  at: number,
) {
  deriveMarket(d, r, at);
  const feature = derive(d, a5Registration(r), at);
  if (feature.features.refusal) fail(feature.features.refusal);
  assertSupport(
    r,
    at,
    d.records.filter((v) => feature.input_ids.includes(v.id)),
  );
  return feature;
}
/** No payload mutation: selects an entire earlier frozen semantic feature/cluster. */
export function shuffledDonor(d: Dataset, r: ControlsRegistration, at: number) {
  const split = splitAt(r, at);
  const times = [
    ...new Set(
      d.records
        .filter(
          (v) =>
            v.kind === "evidence" &&
            v.event_at_ms >= split.start_ms &&
            v.available_at_ms < at,
        )
        .map((v) => v.available_at_ms),
    ),
  ];
  times.sort((a, b) =>
    compareCodeUnits(
      digest({ seed: r.shuffle_seed, at, donor: a }),
      digest({ seed: r.shuffle_seed, at, donor: b }),
    ),
  );
  if (!times.length) fail("SHUFFLE_INSUFFICIENT_DONOR");
  const donor = deriveSemantic(d, r, times[0]);
  return {
    feature: donor,
    payload: d.records.filter(
      (v) => donor.input_ids.includes(v.id) && v.kind === "evidence",
    ),
  };
}

export function trainingFitInput(d: Dataset, r: ControlsRegistration) {
  const train = r.splits[0];
  return {
    rule: "training-post-attempt-mean-base-weight.v1",
    assets: d.assets,
    source_version: d.source_version,
    permissions: d.permissions,
    conditions: d.conditions,
    records: d.records.filter(
      (v) => v.available_at_ms < train.end_ms && v.event_at_ms < train.end_ms,
    ),
    execution_tape: d.execution_tape.filter(
      (v) =>
        v.decision_at_ms >= train.start_ms &&
        v.decision_at_ms < train.end_ms &&
        v.available_at_ms < train.end_ms,
    ),
    parameters: {
      train,
      estimator: r.estimator,
      offsets: r.trailing_offsets_ms,
      age: r.mark_max_age_ms,
      skew: r.max_leg_skew_ms,
      initial_quote_raw: r.initial_quote_raw,
      register_hash: r.fixed_register_hash,
      stress: "fee1-delay500",
      arm: "sentiment-flow",
    },
  };
}
export function exposureFitArtifact(
  d: Dataset,
  r: ControlsRegistration,
  samples: {
    at_ms: number;
    achieved_base_weight_bps: number;
    status: string;
    reason: string;
  }[],
) {
  if (
    samples.length !== r.splits[0].decisions.length ||
    !samples.length ||
    samples.some(
      (v, i) =>
        v.at_ms !== r.splits[0].decisions[i] ||
        !Number.isInteger(v.achieved_base_weight_bps) ||
        v.achieved_base_weight_bps < 0 ||
        v.achieved_base_weight_bps > 10000,
    )
  )
    fail("EXPOSURE_FIT_INCOMPLETE");
  const target = Math.floor(
    samples.reduce((n, v) => n + v.achieved_base_weight_bps, 0) /
      samples.length,
  );
  const artifact = {
    rule: "training-post-attempt-mean-base-weight.v1",
    training_input_hash: digest(trainingFitInput(d, r)),
    training_interval: {
      start_ms: r.splits[0].start_ms,
      end_ms: r.splits[0].end_ms,
    },
    canonical_stress: "fee1-delay500",
    samples,
    base_weight_bps: target,
    quote_weight_bps: 10000 - target,
    fit_scope: "TRAINING_ONLY_FROZEN",
    comparison_scope: "STATIC_TRAINING_AVERAGE_NOT_DYNAMIC_EXACT_MATCH",
  };
  return { ...artifact, artifact_hash: digest(artifact) };
}
