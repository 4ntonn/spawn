import { assert, bytes, hash } from "../common";
import { add, compareCodeUnits, div, mul, rational, type Rational } from "./causal/domain";
import { FIXED_REGISTER } from "./causal/controls-domain";
import { resolveResearchRecords, type ResearchResolution } from "./research-resolution";
import { historicalFactKnownAt, historicalExecutionKnownAt, historicalNativeIdentityAgrees } from "./historical-clock.mjs";
import { researchDatasetSchema, trustedResearchRecordSchema,
  type ResearchDataset, type ResearchPartition, type ResearchPayload, type TrustedResearchRecord } from "./trusted-research-contracts";
import {
  HISTORICAL_ARMS, HISTORICAL_FAMILY, HISTORICAL_LIMITS as LIMITS,
  historicalRegistrationSchema, historicalCellSchema, historicalAttemptSchema, historicalFitSchema,
  historicalInferenceSchema, historicalReportSchema, historicalCellSummarySchema, sourceManifestHash,
  type HistoricalRegistration, type HistoricalCell, type HistoricalFit, type HistoricalAttempt,
  type HistoricalBalance, type HistoricalInference, type HistoricalContrastResult, type HistoricalReport, type HistoricalCellSummary,
} from "./historical-evaluation-contracts";

type Execution = Extract<ResearchPayload, { kind: "execution" }>;
type ExecutionRecord = TrustedResearchRecord & { payload: Execution };
type SemanticRecord = TrustedResearchRecord & { payload: Extract<ResearchPayload, { kind: "semantic" }> };
const ZERO: Rational = { numerator: "0", denominator: "1" };
const ONE: Rational = { numerator: "1", denominator: "1" };
const BPS: Rational = { numerator: "10000", denominator: "1" };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const integer = (v: number | bigint): Rational => rational(BigInt(v), 1n);
const negate = (v: Rational): Rational => rational(-BigInt(v.numerator), BigInt(v.denominator));
const subtract = (a: Rational, b: Rational): Rational => add(a, negate(b));
const compare = (a: Rational, b: Rational): number => {
  const difference = subtract(a, b);
  return BigInt(difference.numerator) < 0n ? -1 : BigInt(difference.numerator) > 0n ? 1 : 0;
};
const minimum = (a: Rational, b: Rational): Rational => compare(a, b) <= 0 ? a : b;
const maximum = (a: Rational, b: Rational): Rational => compare(a, b) >= 0 ? a : b;
const positive = (v: Rational): boolean => BigInt(v.numerator) > 0n && BigInt(v.denominator) > 0n;
const floor = (v: Rational): bigint => {
  const n = BigInt(v.numerator), d = BigInt(v.denominator);
  return n >= 0n ? n / d : -((-n + d - 1n) / d);
};
const ceiling = (v: Rational): bigint => -floor(negate(v));
const sum = (values: readonly Rational[]): Rational => values.reduce(add, ZERO);
const mean = (values: readonly Rational[]): Rational => div(sum(values), integer(values.length));
const terminal = (cell: HistoricalCell): boolean => !["pending", "running"].includes(cell.state);
const cellId = (registration: HistoricalRegistration, partition: ResearchPartition, stress: string, arm: string): string =>
  hash({ registration_hash: hash(registration), partition, stress, arm });
const cellSetHash = (cells: readonly HistoricalCell[]): string => hash(cells.map(cell => ({ id: cell.id, hash: hash(cell) })));

export type HistoricalWork = { version: "historical-work.v1"; upperBound: number; charged: number };
const work = (units: number): HistoricalWork => ({ version: "historical-work.v1", upperBound: units, charged: units });

function nativeOverhead(dataset: ResearchDataset, records: number): number {
  return 256 + 12 * dataset.partitions.reduce((n, p) => n + p.record_hashes.length, 0) + 4 * records;
}
function decisionWork(registration: HistoricalRegistration, recordCount: number, decisions: number): number {
  return (registration.trailing_offsets_ms.length + 4) * (4 * recordCount + 32) + 4 * recordCount + 512 + 6 * decisions;
}
function inferenceSchedule(observations: number, overhead: number) {
  const setup = 384 + 8 * observations, perReplicate = 8 * observations + 96;
  const batch = Math.floor((LIMITS.chunk_work - overhead - setup) / perReplicate);
  assert(batch >= 1, "HISTORICAL_CHUNK_WORK_LIMIT", 422);
  return { setup, perReplicate, batch };
}

export function estimateWorkAndBytes(registration: HistoricalRegistration, dataset: ResearchDataset) {
  const cellCount = registration.splits.length * registration.stresses.length * registration.arms.length;
  const attempts = registration.splits.reduce((n, p) => n + p.decisions.length, 0) * registration.stresses.length * registration.arms.length;
  let decisionTotal = 0, decisionPrepare = 0, decisionChunk = 0, kernelChunk = 0, overhead = 0;
  for (const split of registration.splits) {
    const count = dataset.partitions.find(p => p.partition === split.partition)!.record_hashes.length;
    const native = nativeOverhead(dataset, count), kernel = decisionWork(registration, count, split.decisions.length);
    overhead = Math.max(overhead, native); kernelChunk = Math.max(kernelChunk, kernel);
    decisionChunk = Math.max(decisionChunk, native + kernel);
    decisionTotal += split.decisions.length * registration.stresses.length * registration.arms.length * (native + kernel);
    decisionPrepare += split.decisions.length * registration.stresses.length * registration.arms.length * native;
  }
  const finalCount = registration.splits[2].decisions.length;
  const schedule = inferenceSchedule(finalCount, overhead);
  const inferenceChunk = overhead + schedule.setup + schedule.batch * schedule.perReplicate;
  const inferenceCalls = Math.ceil(LIMITS.replicates / schedule.batch) * HISTORICAL_FAMILY.length;
  const fitWork = 256 + 8 * registration.splits[0].decisions.length;
  const summaryWork = registration.splits.reduce((n, split) => n + 12 * (256 + 20 * split.decisions.length), 0);
  const auxiliaryChunks = 1 + cellCount + 8;
  const preparedWork = decisionPrepare + (inferenceCalls + auxiliaryChunks) * overhead;
  const computeWork = decisionTotal + inferenceCalls * inferenceChunk + summaryWork + fitWork + 8 * 512 + auxiliaryChunks * overhead;
  const totalWork = preparedWork + computeWork + 4096;
  const reservedBytes = attempts * LIMITS.attempt_bytes + cellCount * 2048 + LIMITS.inference_bytes +
    cellCount * 12288 + attempts * 384 + 65536 + 64 * 384 + LIMITS.refusal_bytes;
  assert(cellCount <= LIMITS.cells && decisionChunk <= LIMITS.chunk_work && inferenceChunk <= LIMITS.chunk_work &&
    overhead + fitWork <= LIMITS.chunk_work && overhead + 512 <= LIMITS.chunk_work &&
    registration.splits.every(split => overhead + 256 + 20 * split.decisions.length <= LIMITS.chunk_work) &&
    totalWork <= LIMITS.total_work && reservedBytes <= LIMITS.slot_bytes, "HISTORICAL_JOINT_RESOURCE_LIMIT", 422);
  return { cells: cellCount, attempts, decision_chunk_work: decisionChunk, kernel_decision_work: kernelChunk,
    native_overhead: overhead, inference_chunk_work: inferenceChunk, inference_batch: schedule.batch,
    decision_chunks: attempts, inference_chunks: inferenceCalls, summary_chunks: cellCount,
    prepared_work: preparedWork, compute_work: computeWork, auxiliary_chunks: auxiliaryChunks,
    total_work: totalWork, reserved_bytes: reservedBytes, refusal_bytes: LIMITS.refusal_bytes,
    work_unit: "8KiB-record-schema-hash-selection-bundle;32-fixed-predicates;2048-bit-rational;8KiB-state-quantum.v1" as const };
}

export function validateRegistration(input: unknown, datasetInput: ResearchDataset): HistoricalRegistration {
  const registration = historicalRegistrationSchema.parse(input), dataset = researchDatasetSchema.parse(datasetInput);
  const { manifest_hash: manifestHash, ...manifest } = dataset;
  assert(dataset.state === "sealed" && dataset.seal_at_ms !== null && manifestHash === hash(manifest), "HISTORICAL_DATASET_UNAVAILABLE", 422);
  assert(registration.dataset_id === dataset.id && registration.dataset_hash === manifestHash &&
    registration.allocation_id === dataset.allocation_id && hash(registration.assets) === hash(dataset.assets) &&
    hash(registration.partition_record_counts) === hash(dataset.partitions.map(part => part.record_hashes.length)) &&
    registration.source_manifest_hash === sourceManifestHash(dataset) && registration.fixed_register_hash === hash(FIXED_REGISTER) &&
    hash(registration.inference.family) === hash(HISTORICAL_FAMILY), "HISTORICAL_REGISTRATION_MISMATCH", 422);
  assert(dataset.assets[0].asset_id !== dataset.assets[1].asset_id &&
    new Set(registration.trailing_offsets_ms).size === registration.trailing_offsets_ms.length, "HISTORICAL_AMBIGUOUS_INPUT", 422);
  const partitions = ["train", "calibration", "final"];
  for (let i = 0; i < registration.splits.length; i++) {
    const split = registration.splits[i], interval = dataset.intervals[i];
    assert(split.partition === partitions[i] && dataset.partitions[i].partition === partitions[i] &&
      split.start_ms === interval.start_ms && split.end_ms === interval.end_ms &&
      (!i || split.start_ms >= registration.splits[i - 1].end_ms + registration.embargo_ms), "HISTORICAL_SPLIT_MISMATCH", 422);
    assert(split.decisions.every((at, index) => at >= split.start_ms &&
      at + registration.label_horizon_ms + registration.purge_ms < split.end_ms &&
      (!index || at > split.decisions[index - 1] + registration.label_horizon_ms)), "HISTORICAL_DECISION_SCHEDULE", 422);
  }
  estimateWorkAndBytes(registration, dataset);
  return registration;
}

export function createCells(registration: HistoricalRegistration, dataset: ResearchDataset): HistoricalCell[] {
  const frozen = validateRegistration(registration, dataset);
  return frozen.splits.flatMap(split => frozen.stresses.flatMap(stress => frozen.arms.map(arm => historicalCellSchema.parse({
    version: "spawn.historical-cell.v1", id: cellId(frozen, split.partition, stress.id, arm), registration_hash: hash(frozen),
    dataset_hash: frozen.dataset_hash, partition: split.partition, stress_id: stress.id, arm, partition_input_hash: null,
    cursor: 0, state: "pending", reason: null, initial_equity: null,
    balances: [{ asset_id: frozen.assets[0].asset_id, raw: "0" }, { asset_id: frozen.assets[1].asset_id, raw: frozen.initial_quote_raw }],
    attempts: [],
  }))));
}

function assertCell(registration: HistoricalRegistration, value: HistoricalCell): HistoricalCell {
  const cell = historicalCellSchema.parse(value), split = registration.splits.find(p => p.partition === cell.partition)!;
  assert(cell.registration_hash === hash(registration) && cell.dataset_hash === registration.dataset_hash &&
    cell.id === cellId(registration, cell.partition, cell.stress_id, cell.arm) && cell.cursor === cell.attempts.length &&
    cell.cursor <= split.decisions.length && new Set(cell.balances.map(b => b.asset_id)).size === cell.balances.length,
    "HISTORICAL_CELL_CORRUPT", 500);
  assert((cell.state !== "pending" || cell.cursor === 0) && (cell.state !== "running" || cell.cursor < split.decisions.length) &&
    (!["complete", "partial", "incomparable"].includes(cell.state) || cell.cursor === split.decisions.length) &&
    (cell.cursor === 0 || hash(cell.balances) === hash(cell.attempts[cell.cursor - 1].balances)), "HISTORICAL_CELL_CORRUPT", 500);
  const dailyOpenings = new Map<number, { equity: Rational | null; input_hash: string | null }>();
  for (const [index, attempt] of cell.attempts.entries()) {
    const { attempt_hash, ...body } = attempt;
    assert(attempt.index === index && attempt.decision_at_ms === split.decisions[index] && attempt_hash === hash(body) &&
      attempt.decision_id === hash({ cell: cell.id, index, at: attempt.decision_at_ms }) &&
      attempt.score_at_ms === attempt.decision_at_ms + registration.label_horizon_ms && attempt.feature_at_ms <= attempt.decision_at_ms &&
      attempt.risk_day === Math.floor(attempt.decision_at_ms / 86400000) &&
      (attempt.day_opening_equity === null) === (attempt.day_opening_input_hash === null) &&
      (attempt.donor_at_ms === null || attempt.donor_at_ms >= split.start_ms && attempt.donor_at_ms < attempt.decision_at_ms) &&
      (attempt.fill_at_ms === null || attempt.fill_at_ms > attempt.decision_at_ms && attempt.fill_at_ms <= attempt.score_at_ms) &&
      bytes(JSON.stringify(attempt)) <= LIMITS.attempt_bytes, "HISTORICAL_ATTEMPT_CORRUPT", 500);
    const opening = dailyOpenings.get(attempt.risk_day);
    if (opening) {
      assert(hash(attempt.day_opening_equity) === hash(opening.equity) &&
        attempt.day_opening_input_hash === opening.input_hash, "HISTORICAL_DAILY_OPENING_CHANGED", 500);
    } else {
      const balances = index ? cell.attempts[index - 1].balances : [
        { asset_id: registration.assets[0].asset_id, raw: "0" },
        { asset_id: registration.assets[1].asset_id, raw: registration.initial_quote_raw },
      ];
      assert(attempt.day_opening_equity === null || attempt.decision_input_hash !== null &&
        attempt.day_opening_input_hash === openingInputHash(registration, attempt.decision_at_ms, balances,
          attempt.decision_input_hash, attempt.day_opening_equity), "HISTORICAL_DAILY_OPENING_CHANGED", 500);
      assert(index !== 0 || hash(cell.initial_equity) === hash(attempt.day_opening_equity), "HISTORICAL_DAILY_OPENING_CHANGED", 500);
      dailyOpenings.set(attempt.risk_day, { equity: attempt.day_opening_equity, input_hash: attempt.day_opening_input_hash });
    }
    if (attempt.comparable) {
      const previous = index ? cell.attempts[index - 1].net_equity : cell.initial_equity;
      assert(previous && positive(previous) && attempt.net_equity && attempt.period_return && attempt.costs_complete && attempt.valuation_complete &&
        (!index || cell.attempts[index - 1].comparable) && compare(attempt.period_return, subtract(div(attempt.net_equity, previous), ONE)) === 0,
        "HISTORICAL_ATTEMPT_CORRUPT", 500);
    }
  }
  return cell;
}

function openingInputHash(registration: HistoricalRegistration, at: number, balances: readonly HistoricalBalance[],
  decisionInputHash: string, equity: Rational): string {
  return hash({ rule: registration.risk_day_rule, registration_hash: hash(registration), at,
    risk_day: Math.floor(at / 86400000), balances, decision_input_hash: decisionInputHash, equity });
}

function authorizedRecords(dataset: ResearchDataset, cell: HistoricalCell, input: readonly TrustedResearchRecord[]) {
  const part = dataset.partitions.find(p => p.partition === cell.partition)!;
  assert(input.length === part.record_hashes.length, "HISTORICAL_PARTITION_INCOMPLETE", 422);
  assert(hash(input.map(record => record.record_hash)) === hash(part.record_hashes), "HISTORICAL_RECORD_MISMATCH", 422);
  const expected = new Set(part.record_hashes), seen = new Set<string>();
  const records = input.map(value => {
    const record = trustedResearchRecordSchema.parse(value), { record_hash, ...body } = record;
    assert(record.dataset_id === dataset.id && record.partition === cell.partition && hash(record.scope) === hash(dataset.scope) &&
      expected.has(record_hash) && !seen.has(record_hash) && record_hash === hash(body) && record.payload_hash === hash(record.payload) &&
      bytes(JSON.stringify(record)) <= LIMITS.record_bytes && record.normalizer_version === "trusted_fixture_normalizer_v1",
      "HISTORICAL_RECORD_MISMATCH", 422);
    seen.add(record_hash); return record;
  });
  return records;
}

class Refusal extends Error { constructor(readonly code: string) { super(code); } }
function requireFact(condition: unknown, code: string): asserts condition { if (!condition) throw new Refusal(code); }
type Pair = { prices: [Rational, Rational]; resolution: ResearchResolution; input_hash: string };
function valuationPair(registration: HistoricalRegistration, resolution: ResearchResolution, at: number): Pair {
  requireFact(resolution.status === "resolved", resolution.reason ?? "HISTORICAL_LEG_UNAVAILABLE");
  const marks = registration.assets.map(asset => resolution.records.filter(record => record.payload.kind === "mark" && record.payload.asset_id === asset.asset_id));
  requireFact(marks.every(values => values.length === 1), "HISTORICAL_MARK_UNAVAILABLE");
  const selected = marks.map(values => values[0]);
  requireFact(selected.every(record => at - record.clocks.event_at_ms <= registration.mark_max_age_ms) &&
    Math.abs(selected[0].clocks.event_at_ms - selected[1].clocks.event_at_ms) <= registration.max_leg_skew_ms, "HISTORICAL_MARK_STALE_OR_SKEWED");
  const prices = selected.map((record, index) => {
    const payload = record.payload;
    requireFact(payload.kind === "mark" && payload.currency === registration.valuation_currency && positive(payload.price), "HISTORICAL_MARK_CURRENCY_UNAVAILABLE");
    const leg = resolution.legs.find(value => value.asset_id === registration.assets[index].asset_id);
    requireFact(leg?.multiplier && positive(leg.multiplier), "HISTORICAL_MULTIPLIER_UNAVAILABLE");
    return div(mul(payload.price, leg.multiplier), integer(10n ** BigInt(registration.assets[index].decimals)));
  }) as [Rational, Rational];
  return { prices, resolution, input_hash: hash({ resolution: resolution.input_hash, legs: resolution.legs, marks: selected.map(record => record.record_hash) }) };
}

function knownAt(record: TrustedResearchRecord, dataset: ResearchDataset, at: number): boolean {
  return historicalFactKnownAt(record.clocks, dataset.seal_at_ms!, at);
}

function semantic(records: readonly TrustedResearchRecord[], assetId: string) {
  const evidence = records.filter((record): record is SemanticRecord => record.payload.kind === "semantic" && record.payload.asset_id === assetId);
  requireFact(evidence.length > 0, "HISTORICAL_SEMANTIC_UNAVAILABLE");
  const clusters = new Set(evidence.map(record => record.payload.cluster_id));
  requireFact(clusters.size <= LIMITS.samples, "HISTORICAL_SEMANTIC_CLUSTER_LIMIT");
  const parents = new Map<string, string>();
  const root = (value: string): string => { let current = value; while (parents.has(current)) current = parents.get(current)!; return current; };
  for (const record of evidence) {
    const origin = root(`o:${record.payload.origin_id}`), group = root(`g:${record.payload.independence_group}`);
    if (origin !== group) parents.set(origin, group);
  }
  const groups = new Map<string, Set<number>>();
  for (const record of evidence) {
    const key = root(`o:${record.payload.origin_id}`), values = groups.get(key) ?? new Set<number>();
    values.add(record.payload.direction); groups.set(key, values);
  }
  const directions = new Set(evidence.map(record => record.payload.direction));
  requireFact(!(directions.has(-1) && directions.has(1)) && [...groups.values()].every(values => values.size === 1), "HISTORICAL_CONTRADICTORY_SEMANTIC");
  const values = [...groups.values()].map(group => [...group][0]);
  return { sentiment_bps: Math.trunc(values.reduce((n, value) => n + value, 0) * 10000 / values.length),
    independent_sources: values.filter(value => value === 1).length, cluster_ids: [...clusters].sort(),
    input_hash: hash(evidence.map(record => record.record_hash)) };
}

type Features = { residual: number; flow: number; liquidity: number; sentiment: number; support: number;
  cluster_ids: string[]; feature_hash: string; input_hash: string; donor_at_ms: number | null; feature_at_ms: number };
function features(registration: HistoricalRegistration, dataset: ResearchDataset, records: readonly TrustedResearchRecord[],
  cell: HistoricalCell, at: number, resolve: (cut: number) => ResearchResolution): Features {
  const split = registration.splits.find(p => p.partition === cell.partition)!;
  const cut = cell.arm === "delayed-residual" ? at - registration.semantic_delay_ms : at;
  requireFact(cut >= split.start_ms && registration.trailing_offsets_ms.every(offset => cut - offset >= split.start_ms), "HISTORICAL_FEATURE_OUTSIDE_PARTITION");
  const current = valuationPair(registration, resolve(cut), cut);
  const past = registration.trailing_offsets_ms.map(offset => valuationPair(registration, resolve(cut - offset), cut - offset));
  const currentRatio = div(current.prices[0], current.prices[1]);
  const baseline = mean(past.map(pair => div(pair.prices[0], pair.prices[1])));
  const residual = mul(subtract(div(currentRatio, baseline), ONE), BPS);
  const projected = BigInt(residual.numerator) / BigInt(residual.denominator);
  requireFact(projected >= -10000n && projected <= 10000n, "HISTORICAL_RESIDUAL_UNAVAILABLE");
  const flows = current.resolution.records.filter(record => record.payload.kind === "flow" && record.payload.asset_id === registration.assets[0].asset_id);
  requireFact(flows.length === 1 && flows[0].payload.kind === "flow", "HISTORICAL_FLOW_UNAVAILABLE");
  // The trailing baseline is a feature input too: a mark selected at a trailing cut must not predate the split.
  requireFact([flows[0], ...[current, ...past].flatMap(pair => pair.resolution.records.filter(record => record.payload.kind === "mark"))].every(record =>
    record.clocks.event_at_ms >= split.start_ms && record.clocks.available_at_ms! >= split.start_ms), "HISTORICAL_FEATURE_OUTSIDE_PARTITION");
  let semanticValue = { sentiment_bps: 0, independent_sources: 0, cluster_ids: [] as string[], input_hash: hash([]) }, donor: number | null = null;
  const currentSemantic = current.resolution.records.filter(record => record.payload.kind === "semantic" && record.payload.asset_id === registration.assets[0].asset_id);
  // Cluster grouping stays partition-local for every arm: pre-split semantic records contribute no cluster id.
  const grouping = new Set(currentSemantic.filter(record =>
    record.clocks.event_at_ms >= split.start_ms && record.clocks.available_at_ms! >= split.start_ms)
    .map(record => record.payload.kind === "semantic" ? record.payload.cluster_id : ""));
  if (cell.arm === "sentiment-flow") {
    // Semantic evidence drives this arm's sentiment, so a selected pre-split record refuses like a pre-split mark.
    requireFact(currentSemantic.every(record =>
      record.clocks.event_at_ms >= split.start_ms && record.clocks.available_at_ms! >= split.start_ms), "HISTORICAL_FEATURE_OUTSIDE_PARTITION");
    semanticValue = semantic(current.resolution.records, registration.assets[0].asset_id);
  }
  if (cell.arm === "earlier-semantic-donor") {
    const donors = [...new Set(records.filter(record => record.payload.kind === "semantic" &&
      record.clocks.event_at_ms >= split.start_ms && record.clocks.available_at_ms !== null &&
      record.clocks.available_at_ms >= split.start_ms && record.clocks.available_at_ms < at &&
      knownAt(record, dataset, record.clocks.available_at_ms))
      .map(record => record.clocks.available_at_ms!))];
    donors.sort((a, b) => compareCodeUnits(
      hash({ seed: registration.shuffle_seed, at, donor: a }), hash({ seed: registration.shuffle_seed, at, donor: b }),
    ));
    requireFact(donors.length > 0, "HISTORICAL_DONOR_UNAVAILABLE");
    donor = donors[0];
    const resolved = resolve(donor);
    requireFact(resolved.status === "resolved", resolved.reason ?? "HISTORICAL_DONOR_UNAVAILABLE");
    // The donor cut is in-split, but its resolved evidence set can still select a pre-split semantic record.
    requireFact(resolved.records.filter(record => record.payload.kind === "semantic" && record.payload.asset_id === registration.assets[0].asset_id).every(record =>
      record.clocks.event_at_ms >= split.start_ms && record.clocks.available_at_ms! >= split.start_ms), "HISTORICAL_FEATURE_OUTSIDE_PARTITION");
    semanticValue = semantic(resolved.records, registration.assets[0].asset_id);
  }
  const inputHash = hash({ current: current.input_hash, past: past.map(pair => pair.input_hash),
    flow: flows[0].record_hash, semantic: semanticValue.input_hash });
  const value = { residual: Number(projected), flow: flows[0].payload.flow_bps, liquidity: flows[0].payload.liquidity_bps,
    sentiment: semanticValue.sentiment_bps, support: semanticValue.independent_sources,
    cluster_ids: [...new Set([...grouping, ...semanticValue.cluster_ids])].sort(),
    input_hash: inputHash, donor_at_ms: donor, feature_at_ms: cut };
  return { ...value, feature_hash: hash({ registration: hash(registration), arm: cell.arm, at, value }) };
}

function policy(cell: HistoricalCell, feature: Features, fit: HistoricalFit | null, registration: HistoricalRegistration) {
  if (cell.arm === "training-average-exposure") {
    requireFact(fit && fit.status === "frozen" && fit.target_weight_bps !== null, "HISTORICAL_TRAINING_FIT_UNAVAILABLE");
    return { action: fit.target_weight_bps === 0 ? "reduce" as const : "target" as const, target: fit.target_weight_bps };
  }
  const sentiment = cell.arm === "sentiment-flow" || cell.arm === "earlier-semantic-donor";
  if (sentiment) {
    if (feature.sentiment >= 4000 && feature.flow >= 2000 && feature.support >= 3 && feature.liquidity >= 6000)
      return { action: "target" as const, target: registration.risk.target_weight_bps };
    if (feature.sentiment <= -3000 && feature.flow < 0) return { action: "reduce" as const, target: 0 };
  } else {
    const priceOnly = cell.arm === "price-flow-only";
    if (feature.residual <= -150 && feature.flow >= (priceOnly ? 2000 : 0) && feature.liquidity >= 6000)
      return { action: "target" as const, target: registration.risk.target_weight_bps };
    if (feature.residual >= 200 || (priceOnly && feature.flow < 0)) return { action: "reduce" as const, target: 0 };
  }
  return { action: "hold" as const, target: null };
}

function quantities(balances: readonly HistoricalBalance[]): Map<string, bigint> {
  return new Map(balances.map(balance => [balance.asset_id, BigInt(balance.raw)]));
}
function balancesOf(values: Map<string, bigint>): HistoricalBalance[] {
  requireFact(values.size <= LIMITS.assets, "HISTORICAL_ASSET_LIMIT");
  return [...values].sort(([a], [b]) => compareCodeUnits(a, b)).map(([asset_id, amount]) => ({ asset_id, raw: amount.toString() }));
}
function nativePrice(registration: HistoricalRegistration, dataset: ResearchDataset, records: readonly TrustedResearchRecord[], asset: string, at: number): Rational {
  const candidates = records.filter((record): record is ExecutionRecord => record.payload.kind === "execution" &&
    record.payload.native_asset_id === asset && record.payload.currency === registration.valuation_currency &&
    record.clocks.event_at_ms >= record.payload.decision_at_ms &&
    historicalExecutionKnownAt(record, dataset.seal_at_ms!, record.payload.decision_at_ms, at) &&
    at - record.clocks.event_at_ms <= registration.mark_max_age_ms);
  requireFact(candidates.length > 0, "HISTORICAL_LIABILITY_MARK_UNAVAILABLE");
  const latest = candidates.reduce((a, b) => a.clocks.available_at_ms! >= b.clocks.available_at_ms! ? a : b);
  const tied = candidates.filter(record => record.clocks.available_at_ms === latest.clocks.available_at_ms);
  requireFact(tied.every(record => hash(record.payload.native_price) === hash(latest.payload.native_price)) && positive(latest.payload.native_price), "HISTORICAL_LIABILITY_MARK_AMBIGUOUS");
  return latest.payload.native_price;
}
function equity(registration: HistoricalRegistration, dataset: ResearchDataset, records: readonly TrustedResearchRecord[],
  balances: readonly HistoricalBalance[], pair: Pair, at: number): Rational {
  return sum(balances.map(balance => {
    const amount = BigInt(balance.raw);
    if (!amount) return ZERO;
    const index = registration.assets.findIndex(asset => asset.asset_id === balance.asset_id);
    const price = index >= 0 ? pair.prices[index] : nativePrice(registration, dataset, records, balance.asset_id, at);
    return mul(integer(amount), price);
  }));
}
function exposureWeight(registration: HistoricalRegistration, dataset: ResearchDataset, records: readonly TrustedResearchRecord[],
  balances: readonly HistoricalBalance[], pair: Pair, at: number): number {
  const value = equity(registration, dataset, records, balances, pair, at);
  requireFact(positive(value), "HISTORICAL_NONPOSITIVE_EQUITY");
  const base = balances.find(balance => balance.asset_id === registration.assets[0].asset_id);
  requireFact(base, "HISTORICAL_BALANCE_UNAVAILABLE");
  const weight = floor(mul(div(mul(integer(BigInt(base.raw)), pair.prices[0]), value), BPS));
  requireFact(weight >= 0n && weight <= 10000n, "HISTORICAL_EXPOSURE_UNAVAILABLE");
  return Number(weight);
}

function executionAt(registration: HistoricalRegistration, dataset: ResearchDataset, records: readonly TrustedResearchRecord[], at: number): ExecutionRecord {
  const score = at + registration.label_horizon_ms;
  const candidates = records.filter((record): record is ExecutionRecord => record.payload.kind === "execution" &&
    historicalExecutionKnownAt(record, dataset.seal_at_ms!, at, score));
  requireFact(candidates.length === 1, "HISTORICAL_EXECUTION_FACT_UNAVAILABLE");
  const selected = candidates[0], payload = selected.payload;
  requireFact(payload.currency === registration.valuation_currency && payload.fill_at_ms > at && payload.fill_at_ms <= score &&
    selected.clocks.event_at_ms >= at && selected.clocks.event_at_ms <= payload.fill_at_ms &&
    selected.clocks.available_at_ms! <= payload.fill_at_ms && positive(payload.base_price) && positive(payload.quote_price) && positive(payload.native_price),
    "HISTORICAL_EXECUTION_CLOCK_OR_UNIT_UNAVAILABLE");
  return selected;
}

function chargeCosts(registration: HistoricalRegistration, values: Map<string, bigint>, execution: Execution, outcome: HistoricalAttempt["outcome"],
  feeMultiplier: number): HistoricalAttempt["charges"] {
  const kinds = ["data", "model", "operating", "failed_attempt"];
  requireFact(execution.costs.length === kinds.length && kinds.every(kind => execution.costs.filter(cost => cost.kind === kind).length === 1), "HISTORICAL_COST_FACT_UNAVAILABLE");
  requireFact(execution.costs.every(cost => cost.currency === registration.valuation_currency && positive(cost.price_per_raw_unit) &&
    [registration.assets[0].asset_id, registration.assets[1].asset_id, execution.native_asset_id].includes(cost.asset_id)), "HISTORICAL_COST_UNIT_UNAVAILABLE");
  const charges: HistoricalAttempt["charges"] = [];
  for (const cost of execution.costs) {
    if (cost.kind === "failed_attempt" && (outcome === "held" || outcome === "filled")) continue;
    const amount = BigInt(cost.amount_raw) * BigInt(cost.kind === "failed_attempt" ? feeMultiplier : 1);
    values.set(cost.asset_id, (values.get(cost.asset_id) ?? 0n) - amount);
    charges.push({ kind: cost.kind, asset_id: cost.asset_id, amount_raw: amount.toString() });
  }
  if (outcome === "filled") {
    const amount = BigInt(execution.native_fee_raw) * BigInt(feeMultiplier);
    values.set(execution.native_asset_id, (values.get(execution.native_asset_id) ?? 0n) - amount);
    charges.push({ kind: "native", asset_id: execution.native_asset_id, amount_raw: amount.toString() });
  }
  return charges;
}

function fill(registration: HistoricalRegistration, dataset: ResearchDataset, records: readonly TrustedResearchRecord[], cell: HistoricalCell,
  choice: { action: "target" | "reduce"; target: number }, before: Pair, after: Pair, execution: Execution, values: Map<string, bigint>,
  at: number, dayOpening: Rational | null) {
  const stress = registration.stresses.find(value => value.id === cell.stress_id)!;
  requireFact(execution.execution_available && execution.fill_at_ms - at >= stress.minimum_delay_ms, "HISTORICAL_EXECUTION_NO_FILL");
  const allIn = execution.spread_bps + execution.impact_bps + execution.trading_fee_bps * stress.fee_multiplier;
  requireFact(execution.spread_bps <= registration.risk.max_spread_bps && execution.impact_bps <= registration.risk.max_impact_bps &&
    allIn <= registration.risk.max_all_in_cost_bps, "HISTORICAL_EXECUTION_COST_RISK");
  const equityBefore = equity(registration, dataset, records, cell.balances, before, at);
  requireFact(positive(equityBefore), "HISTORICAL_NONPOSITIVE_EQUITY");
  const baseId = registration.assets[0].asset_id, quoteId = registration.assets[1].asset_id;
  const base = values.get(baseId)!, quote = values.get(quoteId)!;
  const targetValue = mul(equityBefore, div(integer(choice.target), BPS));
  const desired = floor(div(targetValue, before.prices[0])) - base;
  const maxOrder = floor(div(mul(equityBefore, div(integer(registration.risk.max_order_bps), BPS)), before.prices[0]));
  const delta = desired < -maxOrder ? -maxOrder : desired > maxOrder ? maxOrder : desired;
  requireFact(delta !== 0n && (delta > 0n ? delta : -delta) <= BigInt(execution.maximum_base_raw), "HISTORICAL_DEPTH_OR_MINIMUM_NO_FILL");
  const notional = mul(integer(delta < 0n ? -delta : delta), before.prices[0]);
  requireFact(compare(notional, registration.risk.minimum_order_value) >= 0, "HISTORICAL_DEPTH_OR_MINIMUM_NO_FILL");
  const nativeCost = mul(integer(BigInt(execution.native_fee_raw) * BigInt(stress.fee_multiplier)), execution.native_price);
  requireFact(compare(add(div(integer(allIn), BPS), div(nativeCost, notional)),
    div(integer(registration.risk.max_all_in_cost_bps), BPS)) <= 0, "HISTORICAL_EXECUTION_COST_RISK");
  const sameDay = cell.attempts.filter(attempt => Math.floor(attempt.decision_at_ms / 86400000) === Math.floor(at / 86400000));
  const turnover = sum(sameDay.map(attempt => attempt.turnover_value));
  requireFact(dayOpening && positive(dayOpening), "HISTORICAL_DAILY_OPENING_UNAVAILABLE");
  const prices = registration.assets.map((asset, index) => {
    const leg = after.resolution.legs.find(value => value.asset_id === asset.asset_id)!;
    requireFact(leg.multiplier, "HISTORICAL_MULTIPLIER_UNAVAILABLE");
    return div(mul(index === 0 ? execution.base_price : execution.quote_price, leg.multiplier), integer(10n ** BigInt(asset.decimals)));
  });
  const signalRatio = div(before.prices[0], before.prices[1]), fillRatio = div(prices[0], prices[1]);
  const prospectiveTurnover = mul(integer(delta < 0n ? -delta : delta), prices[0]);
  requireFact(compare(add(turnover, prospectiveTurnover), mul(dayOpening, div(integer(registration.risk.daily_turnover_bps), BPS))) <= 0 &&
    compare(div(subtract(dayOpening, equityBefore), dayOpening), div(integer(registration.risk.daily_loss_bps), BPS)) <= 0, "HISTORICAL_DAILY_RISK");
  const adverse = delta > 0n ? subtract(div(fillRatio, signalRatio), ONE) : subtract(ONE, div(fillRatio, signalRatio));
  requireFact(compare(adverse, div(integer(registration.risk.max_slippage_bps), BPS)) <= 0, "HISTORICAL_SLIPPAGE_RISK");
  const spreadImpact = div(integer(execution.spread_bps + execution.impact_bps), BPS);
  const grossQuote = mul(integer(delta < 0n ? -delta : delta), mul(fillRatio, delta > 0n ? add(ONE, spreadImpact) : subtract(ONE, spreadImpact)));
  const gross = delta > 0n ? ceiling(grossQuote) : floor(grossQuote);
  const fee = ceiling(mul(integer(gross), div(integer(execution.trading_fee_bps * stress.fee_multiplier), BPS)));
  requireFact(delta > 0n ? quote >= gross + fee : base >= -delta && gross >= fee, "HISTORICAL_BALANCE_NO_FILL");
  values.set(baseId, base + delta); values.set(quoteId, delta > 0n ? quote - gross - fee : quote + gross - fee);
  const riskValues = new Map(values);
  chargeCosts(registration, riskValues, execution, "filled", stress.fee_multiplier);
  const result = balancesOf(riskValues), valueAfter = equity(registration, dataset, records, result, after, execution.fill_at_ms);
  requireFact(positive(valueAfter) && compare(mul(integer(riskValues.get(baseId)!), prices[0]),
    mul(valueAfter, div(integer(registration.risk.max_position_bps), BPS))) <= 0, "HISTORICAL_POSITION_RISK");
  return { turnover: prospectiveTurnover,
    charge: { kind: "venue" as const, asset_id: quoteId, amount_raw: fee.toString() } };
}

function refusalCode(error: unknown): string | null {
  if (error instanceof Refusal) return error.code;
  if (error instanceof Error && error.message === "RATIONAL_LIMIT") return "HISTORICAL_RATIONAL_LIMIT";
  return null;
}
function assertFit(registration: HistoricalRegistration, value: HistoricalFit | null): HistoricalFit | null {
  if (value === null) return null;
  const fit = historicalFitSchema.parse(value), { fit_hash, ...body } = fit;
  assert(fit_hash === hash(body) && fit.registration_hash === hash(registration) &&
    fit.canonical_cell_id === cellId(registration, "train", registration.stresses[0].id, "sentiment-flow"), "HISTORICAL_FIT_CORRUPT", 500);
  return fit;
}

export function advanceCell(registration: HistoricalRegistration, dataset: ResearchDataset,
  input: readonly TrustedResearchRecord[], prior: HistoricalCell, fitInput: HistoricalFit | null): { cell: HistoricalCell; work: HistoricalWork } {
  const cell = assertCell(registration, prior), fit = assertFit(registration, fitInput);
  if (terminal(cell)) return { cell, work: work(0) };
  const records = authorizedRecords(dataset, cell, input), inputHash = hash(records.map(record => record.record_hash));
  assert(cell.partition_input_hash === null || cell.partition_input_hash === inputHash, "HISTORICAL_PARTITION_CHANGED", 500);
  const split = registration.splits.find(part => part.partition === cell.partition)!, at = split.decisions[cell.cursor];
  const units = decisionWork(registration, records.length, split.decisions.length);
  assert(units + nativeOverhead(dataset, records.length) <= LIMITS.chunk_work, "HISTORICAL_CHUNK_WORK_LIMIT", 422);
  const cache = new Map<number, ResearchResolution>();
  const resolve = (cut: number): ResearchResolution => {
    if (!cache.has(cut)) cache.set(cut, resolveResearchRecords(dataset, records, cut, "historical_fixture"));
    return cache.get(cut)!;
  };
  let before: Pair | null = null, scorePair: Pair | null = null, feature: Features | null = null;
  let execution: ExecutionRecord | null = null, fillHash: string | null = null, initial = cell.initial_equity;
  let outcome: HistoricalAttempt["outcome"] = "refused", reason = "HISTORICAL_FEATURE_UNAVAILABLE";
  let choice: { action: HistoricalAttempt["action"]; target: number | null } = { action: "refuse", target: null };
  let values = quantities(cell.balances), charges: HistoricalAttempt["charges"] = [], turnover: Rational = ZERO;
  let costsComplete = false, valuationComplete = false, afterEquity: Rational | null = null, periodReturn: Rational | null = null;
  let achieved: number | null = null, clusters: string[] = [], fillAt: number | null = null;
  const riskDay = Math.floor(at / 86400000), firstDayAttempt = cell.attempts.find(attempt => attempt.risk_day === riskDay);
  let dayOpening = firstDayAttempt?.day_opening_equity ?? null, dayOpeningHash = firstDayAttempt?.day_opening_input_hash ?? null;
  const scoreAt = at + registration.label_horizon_ms, stress = registration.stresses.find(value => value.id === cell.stress_id)!;
  try {
    before = valuationPair(registration, resolve(at), at);
    const openingValue = equity(registration, dataset, records, cell.balances, before, at);
    if (cell.cursor === 0) initial = openingValue;
    if (!firstDayAttempt) {
      dayOpening = openingValue;
      dayOpeningHash = openingInputHash(registration, at, cell.balances, before.input_hash, openingValue);
    }
    // Attempt clusters stay partition-local: pre-split semantic records never contribute a cluster id.
    const currentClusters = new Set(before.resolution.records.filter(record => record.payload.kind === "semantic" &&
      record.clocks.event_at_ms >= split.start_ms && record.clocks.available_at_ms! >= split.start_ms)
      .map(record => record.payload.kind === "semantic" ? record.payload.cluster_id : ""));
    requireFact(currentClusters.size <= LIMITS.samples, "HISTORICAL_SEMANTIC_CLUSTER_LIMIT");
    clusters = [...currentClusters].sort();
    feature = features(registration, dataset, records, cell, at, resolve);
    clusters = [...new Set([...clusters, ...feature.cluster_ids])].sort();
    requireFact(clusters.length <= LIMITS.samples, "HISTORICAL_SEMANTIC_CLUSTER_LIMIT");
    choice = policy(cell, feature, fit, registration);
    outcome = "held"; reason = "HISTORICAL_NEUTRAL_HOLD";
  } catch (error) {
    const code = refusalCode(error); if (!code) throw error;
    reason = code;
  }
  try {
    execution = executionAt(registration, dataset, records, at);
    requireFact(execution.payload.native_asset_id !== registration.assets[0].asset_id &&
      execution.payload.native_asset_id !== registration.assets[1].asset_id, "HISTORICAL_NATIVE_ASSET_AMBIGUOUS");
    requireFact(historicalNativeIdentityAgrees(records, execution, dataset.seal_at_ms!), "HISTORICAL_NATIVE_ASSET_AMBIGUOUS");
    if (choice.action === "target" || choice.action === "reduce") {
      try {
        requireFact(before, "HISTORICAL_MARK_UNAVAILABLE");
        requireFact(choice.target !== null, "HISTORICAL_TARGET_UNAVAILABLE");
        const fillPair = valuationPair(registration, resolve(execution.payload.fill_at_ms), execution.payload.fill_at_ms);
        fillHash = hash({ execution: execution.record_hash, pair: fillPair.input_hash });
        const candidate = quantities(cell.balances);
        const filled = fill(registration, dataset, records, cell, { action: choice.action, target: choice.target }, before, fillPair,
          execution.payload, candidate, at, dayOpening);
        values = candidate; turnover = filled.turnover; charges.push(filled.charge);
        fillAt = execution.payload.fill_at_ms; outcome = "filled"; reason = "HISTORICAL_HYPOTHETICAL_FILL";
      } catch (error) {
        const code = refusalCode(error); if (!code) throw error;
        outcome = "no_fill"; reason = code;
      }
    }
    charges.push(...chargeCosts(registration, values, execution.payload, outcome, stress.fee_multiplier));
    costsComplete = true;
  } catch (error) {
    const code = refusalCode(error); if (!code) throw error;
    reason = code;
    if (outcome === "held") outcome = "refused";
  }
  let balances = balancesOf(values);
  try {
    scorePair = valuationPair(registration, resolve(scoreAt), scoreAt);
    afterEquity = equity(registration, dataset, records, balances, scorePair, scoreAt);
    requireFact(positive(afterEquity), "HISTORICAL_NONPOSITIVE_EQUITY");
    valuationComplete = true;
    const previous = cell.attempts.length ? cell.attempts[cell.attempts.length - 1] : null;
    const reference = previous ? previous.net_equity : initial;
    if (reference && positive(reference) && (!previous || previous.comparable) && costsComplete)
      periodReturn = subtract(div(afterEquity, reference), ONE);
    if (before && costsComplete) achieved = exposureWeight(registration, dataset, records, balances, before, at);
  } catch (error) {
    const code = refusalCode(error); if (!code) throw error;
    if (!valuationComplete) { afterEquity = null; reason = code; }
  }
  const comparable = costsComplete && valuationComplete && periodReturn !== null;
  let body: Omit<HistoricalAttempt, "attempt_hash"> = {
    index: cell.cursor, decision_id: hash({ cell: cell.id, index: cell.cursor, at }), decision_at_ms: at,
    feature_at_ms: feature?.feature_at_ms ?? at, donor_at_ms: feature?.donor_at_ms ?? null,
    fill_at_ms: fillAt, score_at_ms: scoreAt, actual_delay_ms: execution ? execution.payload.fill_at_ms - at : null,
    risk_day: riskDay, day_opening_equity: dayOpening, day_opening_input_hash: dayOpeningHash,
    outcome, reason, action: choice.action, target_weight_bps: choice.target, achieved_base_weight_bps: achieved,
    cluster_ids: clusters, feature_hash: feature?.feature_hash ?? null, decision_input_hash: before?.input_hash ?? null,
    causal_input_hash: feature?.input_hash ?? before?.input_hash ?? null,
    fill_input_hash: fillHash, score_input_hash: scorePair?.input_hash ?? null,
    cost_input_hash: execution ? hash({ record: execution.record_hash, rule: registration.cost_rule, stress }) : null,
    input_hash: hash({ partition: inputHash, decision: before?.input_hash ?? null, feature: feature?.input_hash ?? null,
      fill: fillHash, execution: execution?.record_hash ?? null, scoring: scorePair?.input_hash ?? null }),
    comparable, costs_complete: costsComplete, valuation_complete: valuationComplete,
    net_equity: afterEquity, period_return: periodReturn, turnover_value: turnover, balances, charges,
  };
  let attempt = historicalAttemptSchema.parse({ ...body, attempt_hash: hash(body) }), exhausted = false;
  if (bytes(JSON.stringify(attempt)) > LIMITS.attempt_bytes) {
    exhausted = true; balances = copy(cell.balances);
    body = { ...body, outcome: "failed", reason: "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED", action: "refuse", target_weight_bps: null,
      achieved_base_weight_bps: null, comparable: false, costs_complete: false, valuation_complete: false,
      net_equity: null, period_return: null, turnover_value: ZERO, balances, charges: [], cluster_ids: [] };
    attempt = historicalAttemptSchema.parse({ ...body, attempt_hash: hash(body) });
    assert(bytes(JSON.stringify(attempt)) <= LIMITS.attempt_bytes, "HISTORICAL_REFUSAL_SLOT_EXHAUSTED", 500);
  }
  const attempts = [...cell.attempts, attempt], finished = attempts.length === split.decisions.length;
  const state: HistoricalCell["state"] = exhausted ? "failed" : !finished ? "running" : attempts.every(value => value.comparable) ? "complete" :
    attempts.some(value => value.comparable) ? "partial" : "incomparable";
  return { cell: historicalCellSchema.parse({ ...cell, partition_input_hash: inputHash, cursor: attempts.length, state,
    reason: exhausted ? attempt.reason : finished && state !== "complete" ? "HISTORICAL_INCOMPLETE_COMPARABILITY" : null,
    initial_equity: initial, balances, attempts }), work: work(units) };
}

export function freezeFit(registration: HistoricalRegistration, trainingCells: readonly HistoricalCell[], trainingInputHash: string): HistoricalFit {
  const candidates = trainingCells.filter(cell => cell.partition === "train" && cell.stress_id === registration.stresses[0].id && cell.arm === "sentiment-flow");
  assert(candidates.length === 1, "HISTORICAL_CANONICAL_TRAINING_REQUIRED", 409);
  const cell = assertCell(registration, candidates[0]);
  assert(terminal(cell) && cell.partition_input_hash === trainingInputHash, "HISTORICAL_TRAINING_NOT_FROZEN", 409);
  const samples = cell.attempts.map(attempt => ({ at_ms: attempt.decision_at_ms, attempt_hash: attempt.attempt_hash,
    achieved_base_weight_bps: attempt.achieved_base_weight_bps, outcome: attempt.outcome, reason: attempt.reason }));
  const available = samples.length === registration.splits[0].decisions.length && samples.every(sample => sample.achieved_base_weight_bps !== null);
  const target = available ? Math.floor(samples.reduce((n, sample) => n + sample.achieved_base_weight_bps!, 0) / samples.length) : null;
  const body = { version: "spawn.historical-fit.v1" as const, registration_hash: hash(registration),
    rule: "training-post-attempt-mean-base-weight.v1" as const, status: available ? "frozen" as const : "unavailable" as const,
    reason: available ? null : "HISTORICAL_TRAINING_EXPOSURE_UNAVAILABLE", training_input_hash: trainingInputHash,
    canonical_cell_id: cell.id, samples, target_weight_bps: target,
    scope: "static-training-average-not-dynamic-matching" as const };
  return historicalFitSchema.parse({ ...body, fit_hash: hash(body) });
}

function assertFamily(registration: HistoricalRegistration, cells: readonly HistoricalCell[]) {
  const expected = registration.splits.flatMap(split => registration.stresses.flatMap(stress =>
    registration.arms.map(arm => cellId(registration, split.partition, stress.id, arm))));
  assert(cells.length === expected.length && new Set(cells.map(cell => cell.id)).size === expected.length &&
    cells.every(cell => expected.includes(cell.id) && cell.registration_hash === hash(registration) && terminal(cell)),
    "HISTORICAL_CELL_FAMILY_INCOMPLETE", 409);
}
const emptyTail = (): HistoricalInference["block"] => ({ lower: [], upper: [], exceedances: 0 });
function contrastSeed(registration: HistoricalRegistration, index: number): number {
  return Number.parseInt(hash({ seed: registration.inference.seed, contrast: HISTORICAL_FAMILY[index] }).slice(7, 15), 16) || 1;
}
export function createInference(registration: HistoricalRegistration, cells: readonly HistoricalCell[]): HistoricalInference {
  assertFamily(registration, cells);
  return historicalInferenceSchema.parse({ version: "spawn.historical-inference.v1", registration_hash: hash(registration),
    cells_hash: cellSetHash(cells), state: "pending", contrast_index: 0, replicate: 0, rng_state: contrastSeed(registration, 0),
    block: emptyTail(), cluster: emptyTail(), results: [], reason: null, qualification: "synthetic_descriptive_only",
    inference_qualification: "unavailable", economic_claim: "unavailable", live_execution_available: false });
}

type Group = { sum: Rational; count: number };
type Pairing = { values: Rational[]; blocks: Group[]; clusters: Group[]; observed: Rational; input_hash: string };
function pairing(registration: HistoricalRegistration, cells: readonly HistoricalCell[], index: number): Pairing {
  const stress = registration.stresses[Math.floor(index / 5)], control = registration.arms[1 + index % 5];
  const selected = ["sentiment-flow", control].map(arm => cells.find(cell => cell.id === cellId(registration, "final", stress.id, arm)));
  requireFact(selected.every(Boolean), "HISTORICAL_CONTRAST_CELL_UNAVAILABLE");
  const [treatment, comparator] = selected.map(cell => assertCell(registration, cell!));
  requireFact(treatment.state === "complete" && comparator.state === "complete" && treatment.attempts.length === registration.splits[2].decisions.length &&
    comparator.attempts.length === treatment.attempts.length, "HISTORICAL_CONTRAST_INCOMPARABLE");
  const values: Rational[] = [], memberships: string[][] = [];
  for (let i = 0; i < treatment.attempts.length; i++) {
    const a = treatment.attempts[i], b = comparator.attempts[i];
    requireFact(a.comparable && b.comparable && a.period_return !== null && b.period_return !== null &&
      a.decision_at_ms === b.decision_at_ms && a.cluster_ids.length > 0 && b.cluster_ids.length > 0,
      "HISTORICAL_PAIRED_OBSERVATION_UNAVAILABLE");
    values.push(subtract(a.period_return, b.period_return));
    memberships.push([...new Set([...a.cluster_ids, ...b.cluster_ids])].sort());
  }
  const parents = values.map((_, index) => index), first = new Map<string, number>();
  const root = (index: number): number => {
    let current = index;
    while (parents[current] !== current) current = parents[current];
    while (parents[index] !== index) { const next = parents[index]; parents[index] = current; index = next; }
    return current;
  };
  for (let i = 0; i < memberships.length; i++) for (const cluster of memberships[i]) {
    const prior = first.get(cluster);
    if (prior === undefined) first.set(cluster, i); else parents[root(i)] = root(prior);
  }
  const clusters = new Map<number, Rational[]>();
  for (let i = 0; i < values.length; i++) { const key = root(i), group = clusters.get(key) ?? []; group.push(values[i]); clusters.set(key, group); }
  const blocks: Group[] = [], blockSize = registration.inference.chronological_block_decisions;
  for (let offset = 0; offset < values.length; offset += blockSize) {
    const group = values.slice(offset, offset + blockSize); blocks.push({ sum: sum(group), count: group.length });
  }
  return { values, blocks, clusters: [...clusters.values()].map(group => ({ sum: sum(group), count: group.length })), observed: mean(values),
    input_hash: hash({ treatment: treatment.attempts.map(attempt => attempt.attempt_hash),
      comparator: comparator.attempts.map(attempt => attempt.attempt_hash), block_size: blockSize,
      clusters: memberships }) };
}

function randomIndex(state: { value: number }, size: number): number {
  const limit = Math.floor(0xffffffff / size) * size;
  for (let draw = 0; draw < 4; draw++) {
    let value = state.value; value ^= value << 13; value ^= value >>> 17; value ^= value << 5;
    state.value = value >>> 0;
    const candidate = state.value - 1;
    if (candidate < limit) return candidate % size;
  }
  throw new Refusal("HISTORICAL_RANDOM_DRAW_LIMIT");
}
function resample(groups: readonly Group[], random: { value: number }): Rational {
  let total: Rational = ZERO, count = 0;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[randomIndex(random, groups.length)];
    total = add(total, group.sum); count += group.count;
  }
  return div(total, integer(count));
}
function insertTail(values: Rational[], value: Rational, lower: boolean): Rational[] {
  let start = 0, end = values.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (compare(values[middle], value) <= 0) start = middle + 1; else end = middle;
  }
  const result = [...values.slice(0, start), value, ...values.slice(start)];
  if (result.length > LIMITS.tail_size) { if (lower) result.pop(); else result.shift(); }
  return result;
}
function retainReplicate(tail: HistoricalInference["block"], sampled: Rational, observed: Rational) {
  tail.lower = insertTail(tail.lower, sampled, true); tail.upper = insertTail(tail.upper, sampled, false);
  if (compare(subtract(sampled, observed), observed) >= 0) tail.exceedances++;
}
function intervals(tail: HistoricalInference["block"], observed: Rational) {
  const lowIndex = Math.floor(25 * (LIMITS.replicates - 1) / 1000), highIndex = Math.floor(975 * (LIMITS.replicates - 1) / 1000);
  const low = tail.lower[lowIndex], high = tail.upper[highIndex - (LIMITS.replicates - tail.upper.length)];
  requireFact(low && high, "HISTORICAL_ORDER_STATISTIC_UNAVAILABLE");
  return { percentile: { low, high }, basic: { low: subtract(mul(integer(2), observed), high), high: subtract(mul(integer(2), observed), low) },
    p: rational(BigInt(tail.exceedances + 1), BigInt(LIMITS.replicates + 1)) };
}
function unavailableContrast(id: string, pairHash: string, reason: string, paired?: Pairing): HistoricalContrastResult {
  return { id, status: "unavailable", reason, pair_hash: pairHash, observations: paired?.values.length ?? 0,
    blocks: paired?.blocks.length ?? 0, clusters: paired?.clusters.length ?? 0, observed_mean: paired?.observed ?? null,
    block_percentile: null, block_basic: null, cluster_percentile: null, cluster_basic: null, conservative_union: null,
    block_p: null, cluster_p: null, conservative_p: null, holm_adjusted_p: null,
    inference_qualification: "unavailable", economic_claim: "unavailable" };
}
function finishContrast(state: HistoricalInference, paired: Pairing): HistoricalContrastResult {
  const block = intervals(state.block, paired.observed), cluster = intervals(state.cluster, paired.observed);
  const all = [block.percentile, block.basic, cluster.percentile, cluster.basic];
  return { id: HISTORICAL_FAMILY[state.contrast_index], status: "descriptive", reason: null, pair_hash: paired.input_hash,
    observations: paired.values.length, blocks: paired.blocks.length, clusters: paired.clusters.length, observed_mean: paired.observed,
    block_percentile: block.percentile, block_basic: block.basic, cluster_percentile: cluster.percentile, cluster_basic: cluster.basic,
    conservative_union: { low: all.map(value => value.low).reduce(minimum), high: all.map(value => value.high).reduce(maximum) },
    block_p: block.p, cluster_p: cluster.p, conservative_p: maximum(block.p, cluster.p), holm_adjusted_p: null,
    inference_qualification: "unavailable", economic_claim: "unavailable" };
}
function holm(results: readonly HistoricalContrastResult[]): HistoricalContrastResult[] {
  const sorted = results.map((result, index) => ({ index, p: result.conservative_p ?? ONE }))
    .sort((a, b) => compare(a.p, b.p) || a.index - b.index);
  const adjusted = new Map<number, Rational>(); let running: Rational = ZERO;
  for (let i = 0; i < sorted.length; i++) {
    running = maximum(running, minimum(ONE, mul(sorted[i].p, integer(HISTORICAL_FAMILY.length - i))));
    adjusted.set(sorted[i].index, running);
  }
  return results.map((result, index) => ({ ...result, holm_adjusted_p: result.status === "descriptive" ? adjusted.get(index)! : null }));
}

export function advanceInference(registration: HistoricalRegistration, cells: readonly HistoricalCell[], prior: HistoricalInference):
  { state: HistoricalInference; work: HistoricalWork } {
  const state = historicalInferenceSchema.parse(prior);
  assert(state.registration_hash === hash(registration) && state.cells_hash === cellSetHash(cells) &&
    state.contrast_index === state.results.length && state.results.every((result, index) => result.id === HISTORICAL_FAMILY[index]),
    "HISTORICAL_INFERENCE_CORRUPT", 500);
  if (state.state === "complete" || state.state === "unavailable") return { state, work: work(0) };
  const n = registration.splits[2].decisions.length;
  const counts = registration.partition_record_counts;
  const overhead = 256 + 12 * counts.reduce((total, count) => total + count, 0) + 4 * Math.max(...counts);
  const { setup, perReplicate, batch } = inferenceSchedule(n, overhead);
  let paired: Pairing | undefined, result: HistoricalContrastResult | null = null, performed = 0;
  try {
    paired = pairing(registration, cells, state.contrast_index);
    requireFact(registration.inference.dependence === "declared-fixture-stationary-blocks-exchangeable-clusters", "HISTORICAL_DEPENDENCE_UNAVAILABLE");
    requireFact(paired.blocks.length >= registration.inference.minimum_blocks && paired.clusters.length >= registration.inference.minimum_clusters,
      "HISTORICAL_INSUFFICIENT_DEPENDENCE_UNITS");
    const random = { value: state.rng_state };
    const count = Math.min(batch, LIMITS.replicates - state.replicate);
    for (; performed < count; performed++) {
      retainReplicate(state.block, resample(paired.blocks, random), paired.observed);
      retainReplicate(state.cluster, resample(paired.clusters, random), paired.observed);
      state.replicate++;
    }
    state.rng_state = random.value;
    if (state.replicate === LIMITS.replicates) result = finishContrast(state, paired);
  } catch (error) {
    const code = refusalCode(error); if (!code) throw error;
    result = unavailableContrast(HISTORICAL_FAMILY[state.contrast_index], paired?.input_hash ?? hash({ cells: state.cells_hash, index: state.contrast_index }), code, paired);
  }
  if (result) {
    state.results.push(result); state.contrast_index++; state.replicate = 0;
    state.block = emptyTail(); state.cluster = emptyTail();
    if (state.contrast_index < HISTORICAL_FAMILY.length) state.rng_state = contrastSeed(registration, state.contrast_index);
  }
  if (state.contrast_index === HISTORICAL_FAMILY.length) {
    state.results = holm(state.results);
    state.state = state.results.every(value => value.status === "descriptive") ? "complete" : "unavailable";
    state.reason = state.state === "unavailable" ? "HISTORICAL_COMPLETE_FAMILY_UNAVAILABLE" : null;
  } else state.state = "running";
  assert(bytes(JSON.stringify(state)) <= LIMITS.inference_bytes, "HISTORICAL_INFERENCE_BYTES_EXHAUSTED", 409);
  return { state: historicalInferenceSchema.parse(state), work: work(setup + batch * perReplicate) };
}

export function summarizeCell(registration: HistoricalRegistration, input: HistoricalCell, fitInput: HistoricalFit):
  { summary: HistoricalCellSummary; work: HistoricalWork } {
  const cell = assertCell(registration, input), fit = assertFit(registration, fitInput)!;
  assert(terminal(cell), "HISTORICAL_CELL_NOT_TERMINAL", 409);
  const planned = registration.splits.find(split => split.partition === cell.partition)!.decisions.length;
  const complete = cell.state === "complete" && cell.attempts.length === planned && cell.initial_equity !== null && positive(cell.initial_equity);
  let peak = cell.initial_equity, drawdown: Rational | null = complete ? ZERO : null;
  if (complete) for (const attempt of cell.attempts) {
    assert(attempt.net_equity !== null, "HISTORICAL_CELL_CORRUPT", 500);
    peak = maximum(peak!, attempt.net_equity);
    drawdown = maximum(drawdown!, div(subtract(peak, attempt.net_equity), peak));
  }
  const chargeTotals = new Map<string, HistoricalAttempt["charges"][number]>();
  for (const attempt of cell.attempts) for (const charge of attempt.charges) {
    const key = `${charge.kind}:${charge.asset_id}`, old = chargeTotals.get(key);
    chargeTotals.set(key, { ...charge, amount_raw: (BigInt(old?.amount_raw ?? "0") + BigInt(charge.amount_raw)).toString() });
  }
  const weights = cell.attempts.map(attempt => attempt.achieved_base_weight_bps);
  const average = weights.length === planned && weights.every(value => value !== null) ?
    Math.floor(weights.reduce<number>((total, value) => total + value!, 0) / weights.length) : null;
  const target = cell.arm === "training-average-exposure" ? fit.target_weight_bps : registration.risk.target_weight_bps;
  const finalEquity = complete ? cell.attempts[cell.attempts.length - 1].net_equity : null;
  const summary = historicalCellSummarySchema.parse({ id: cell.id, partition: cell.partition, stress_id: cell.stress_id, arm: cell.arm,
    state: cell.state, reason: cell.reason, attempts: cell.attempts.length,
    filled: cell.attempts.filter(attempt => attempt.outcome === "filled").length,
    no_fills: cell.attempts.filter(attempt => attempt.outcome === "no_fill").length,
    refused: cell.attempts.filter(attempt => attempt.outcome === "refused").length,
    failed: cell.attempts.filter(attempt => attempt.outcome === "failed").length,
    coverage_bps: Math.floor(cell.attempts.filter(attempt => attempt.comparable && ["filled", "held"].includes(attempt.outcome)).length * 10000 / planned),
    initial_equity: cell.initial_equity, net_equity: finalEquity,
    net_return: finalEquity && cell.initial_equity ? subtract(div(finalEquity, cell.initial_equity), ONE) : null,
    maximum_drawdown: drawdown, turnover_value: sum(cell.attempts.map(attempt => attempt.turnover_value)),
    final_exposures: cell.balances, aggregate_charges: [...chargeTotals.values()].sort((a, b) => compareCodeUnits(`${a.kind}:${a.asset_id}`, `${b.kind}:${b.asset_id}`)),
    mean_base_weight_bps: average, target_mismatch_bps: average !== null && target !== null ? average - target : null,
    timing: cell.attempts.map(attempt => ({ decision_at_ms: attempt.decision_at_ms, actual_delay_ms: attempt.actual_delay_ms,
      outcome: attempt.outcome, reason: attempt.reason, input_hash: attempt.input_hash })),
    attempts_hash: hash(cell.attempts), partition_input_hash: cell.partition_input_hash,
  });
  assert(bytes(JSON.stringify(summary)) <= 12288 + 384 * planned, "HISTORICAL_SUMMARY_BYTES_EXHAUSTED", 409);
  return { summary, work: work(256 + 20 * planned) };
}

export function summarize(registration: HistoricalRegistration, cells: readonly HistoricalCell[], fitInput: HistoricalFit,
  inferenceInput: HistoricalInference, precomputedSummaries?: readonly HistoricalCellSummary[]): HistoricalReport {
  assertFamily(registration, cells);
  const fit = assertFit(registration, fitInput)!, inference = historicalInferenceSchema.parse(inferenceInput);
  assert(["complete", "unavailable"].includes(inference.state) && inference.registration_hash === hash(registration) &&
    inference.cells_hash === cellSetHash(cells) && inference.results.length === HISTORICAL_FAMILY.length, "HISTORICAL_INFERENCE_NOT_TERMINAL", 409);
  const summaries = cells.map(cell => summarizeCell(registration, cell, fit).summary);
  if (precomputedSummaries) {
    // A supplied summary is serialized state, not evidence: its coverage and
    // outcome counts feed family_complete/mechanical_success below, so it
    // must match the summary recomputed from the cell attempts exactly.
    const supplied = precomputedSummaries.map(value => historicalCellSummarySchema.parse(value));
    assert(supplied.length === summaries.length && supplied.every(value =>
      summaries.some(summary => summary.id === value.id && hash(summary) === hash(value))),
      "HISTORICAL_SUMMARY_MISMATCH", 500);
  }
  assert(summaries.length === cells.length && new Set(summaries.map(value => value.id)).size === cells.length &&
    cells.every(cell => summaries.some(value => value.id === cell.id && value.attempts_hash === hash(cell.attempts) &&
      value.partition_input_hash === cell.partition_input_hash && value.state === cell.state)), "HISTORICAL_SUMMARY_MISMATCH", 500);
  const familyComplete = inference.state === "complete" && summaries.every(value => value.state === "complete" &&
    value.coverage_bps >= registration.success.minimum_coverage_bps);
  const statisticsPass = inference.results.every(value => value.conservative_union !== null && value.holm_adjusted_p !== null &&
    compare(value.conservative_union.low, registration.success.minimum_mean_effect) > 0 && compare(value.holm_adjusted_p, rational(1n, 20n)) <= 0);
  const drawdownPass = registration.stresses.every(stress => {
    const selected = summaries.filter(value => value.partition === "final" && value.stress_id === stress.id);
    const treatment = selected.find(value => value.arm === "sentiment-flow")!;
    return treatment.maximum_drawdown !== null && treatment.net_equity !== null && selected.every(value =>
      value.maximum_drawdown !== null && value.net_equity !== null && compare(treatment.maximum_drawdown!, value.maximum_drawdown) <= 0 &&
      (value.arm === "sentiment-flow" || compare(treatment.net_equity!, value.net_equity) > 0));
  });
  return historicalReportSchema.parse({ version: "spawn.historical-report.v1", registration_hash: hash(registration), dataset_hash: registration.dataset_hash,
    qualification: { authorship: "synthetic_fixture", authentication: "unqualified", fixture_id: "paired-revision-v1", external_untouchedness: "unqualified" },
    cells_hash: inference.cells_hash, fit_hash: fit.fit_hash, inference_hash: hash(inference), family_complete: familyComplete,
    mechanical_success: familyComplete && statisticsPass && drawdownPass, cells: summaries, inference,
    economic_claim: "unavailable", live_execution_available: false, stress_attribution: "coupled-fee-and-minimum-delay-not-factorial",
    exposure_comparator: "static-training-average-not-dynamic-matching" });
}
