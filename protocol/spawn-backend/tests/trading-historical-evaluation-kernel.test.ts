import { describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { add, mul, rational } from "../src/trading/causal/domain";
import { resolveResearchRecords } from "../src/trading/research-resolution";
import { trustedResearchFixtureCorpus, TRUSTED_RESEARCH_FIXTURE_TIME } from "../src/trading/trusted-research-fixtures";
import {
  researchDatasetSchema, trustedResearchRecordSchema, RESEARCH_FIXTURE_QUALIFICATION,
  type ResearchCorpusPart, type TrustedResearchRecord,
} from "../src/trading/trusted-research-contracts";
import {
  fixtureHistoricalRegistration, historicalAttemptSchema, historicalCellSchema, historicalRegistrationSchema,
  HISTORICAL_ARMS, HISTORICAL_FAMILY, HISTORICAL_LIMITS,
  type HistoricalCell, type HistoricalFit, type HistoricalInference,
} from "../src/trading/historical-evaluation-contracts";
import {
  validateRegistration, estimateWorkAndBytes, createCells, advanceCell, freezeFit,
  createInference, advanceInference, summarizeCell, summarize,
} from "../src/trading/historical-evaluation-kernel";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ONE = { numerator: "1", denominator: "1" }, ZERO = { numerator: "0", denominator: "1" };
const DAY_MS = 86400000;

function withoutExecutionCosts(part: ResearchCorpusPart) {
  for (const record of part.records) if (record.payload.kind === "execution") {
    record.payload.native_fee_raw = "0";
    record.payload.trading_fee_bps = 0; record.payload.spread_bps = 0; record.payload.impact_bps = 0;
    for (const cost of record.payload.costs) cost.amount_raw = "0";
  }
}

function firstAttemptDataLoss(part: ResearchCorpusPart) {
  withoutExecutionCosts(part);
  const first = part.records.filter(record => record.payload.kind === "execution")
    .sort((a, b) => a.clocks.event_at_ms - b.clocks.event_at_ms)[0];
  if (first.payload.kind !== "execution") throw new Error("TEST_EXECUTION_REQUIRED");
  first.payload.costs.find(cost => cost.kind === "data")!.amount_raw = "6000000";
}

function moveSourceClock(record: ResearchCorpusPart["records"][number], at: number) {
  record.clocks = { ...record.clocks, event_at_ms: at, asserted_first_seen_at_ms: at,
    historical_first_available_at_ms: at, available_at_ms: at, effective_from_ms: at };
}

function pureFixture(change?: (part: ResearchCorpusPart) => void) {
  const scope = { owner_id: "kernel-owner", project_id: "kernel-project", room_id: "kernel-room" };
  const corpus = trustedResearchFixtureCorpus(scope.owner_id), datasetId = "kernel-pure-synthetic";
  for (const part of corpus) change?.(part);
  const localClock = Math.max(TRUSTED_RESEARCH_FIXTURE_TIME + 1_000_000, ...corpus.flatMap(part => part.records.map(record => record.clocks.expires_at_ms))) + 1000;
  const producer = hash("pure-kernel-fixture-producer");
  const records = new Map<string, TrustedResearchRecord[]>();
  for (const part of corpus) {
    const encoded = JSON.stringify(part), rawHash = hash(encoded), normalized: TrustedResearchRecord[] = [];
    for (const wire of part.records) {
      const previous = wire.parent_id ? normalized.find(record => record.id === wire.parent_id) : null;
      const body = { version: "spawn.trusted-research-record.v1", scope, dataset_id: datasetId, partition: part.partition,
        qualification: RESEARCH_FIXTURE_QUALIFICATION,
        original: { store_id: "pure-kernel-fixture", original_id: `original-${part.partition}`, original_hash: hash(`original-${part.partition}`),
          raw_byte_hash: rawHash, raw_byte_count: new TextEncoder().encode(encoded).byteLength,
          capture_fact_hash: hash(`synthetic-capture-${part.partition}`) },
        source: { provider_id: "authored_observation_fixture", account_ref: "fixture_account", account_authentication: "unqualified_fixture",
          destination_profile_id: "fixture_local_observation_v1", operation_id: "read_authored_observation_v1", producer_policy_hash: producer,
          request_hash: hash(part.partition), receipt_id: null, rights_hash: hash("synthetic-rights"), rights_version: 1,
          source_universe: ["authored-source"], source_universe_hash: hash(["authored-source"]), gaps: [], exclusions: [] },
        normalizer_version: "trusted_fixture_normalizer_v1", dataset_version: "trusted_fixture_dataset_v1",
        id: wire.id, lineage: wire.lineage, revision: wire.revision, previous_hash: previous?.record_hash ?? null,
        source_event_id: wire.source_event_id, source_id: wire.source_id,
        clocks: { ...wire.clocks, received_at_ms: localClock - 2, recorded_at_ms: localClock - 1, locally_usable_at_ms: localClock },
        payload: wire.payload, payload_hash: hash(wire.payload) };
      normalized.push(trustedResearchRecordSchema.parse({ ...body, record_hash: hash(body) }));
    }
    records.set(part.partition, normalized);
  }
  const identities = corpus[0].records.filter(record => record.payload.kind === "identity").map(record =>
    record.payload.kind === "identity" ? record.payload.asset : null);
  const body = { version: "spawn.trusted-research-dataset.v1", id: datasetId, scope, qualification: RESEARCH_FIXTURE_QUALIFICATION,
    allocation_id: hash("pure-allocation"), producer_policy_hash: producer, corpus_id: "authored-paired-corpus-v1", grant_hash: hash("synthetic-grant"),
    state: "sealed", reason: null, seal_at_ms: localClock,
    partitions: corpus.map(part => ({ partition: part.partition, plan_id: `plan-${part.partition}`, original_id: `original-${part.partition}`,
      raw_hash: hash(JSON.stringify(part)), record_hashes: records.get(part.partition)!.map(record => record.record_hash) })),
    assets: identities, intervals: corpus.map(part => ({ start_ms: Math.min(...part.records.map(record => record.clocks.event_at_ms)),
      end_ms: Math.max(...part.records.map(record => record.clocks.expires_at_ms)) })),
    source_event_ids: corpus.flatMap(part => part.records.map(record => record.source_event_id)),
    untouched_scope: "native_sql_owner_only", live_execution_available: false };
  const dataset = researchDatasetSchema.parse({ ...body, manifest_hash: hash(body) });
  const registration = validateRegistration(fixtureHistoricalRegistration(dataset), dataset);
  return { dataset, registration, records };
}

function runCell(fixture: ReturnType<typeof pureFixture>, cell: HistoricalCell, fit: HistoricalFit | null = null) {
  let current = cell;
  for (let calls = 0; calls < HISTORICAL_LIMITS.decisions; calls++) {
    if (!["pending", "running"].includes(current.state)) return current;
    const advanced = advanceCell(fixture.registration, fixture.dataset, fixture.records.get(current.partition)!, current, fit);
    const overhead = estimateWorkAndBytes(fixture.registration, fixture.dataset).native_overhead;
    expect(advanced.work.charged).toBe(advanced.work.upperBound);
    expect(advanced.work.upperBound + overhead).toBeLessThanOrEqual(4096);
    current = clone(advanced.cell);
  }
  throw new Error("TEST_CELL_DID_NOT_TERMINATE");
}

function training(fixture: ReturnType<typeof pureFixture>) {
  const cells = createCells(fixture.registration, fixture.dataset);
  const canonical = runCell(fixture, cells.find(cell => cell.partition === "train" && cell.arm === "sentiment-flow" && cell.stress_id === "fee1-min-delay500")!);
  const fit = freezeFit(fixture.registration, [canonical], canonical.partition_input_hash!);
  return { cells, canonical, fit };
}

describe("pure historical accounting over explicit synthetic records", () => {
  it("replays the same balances, charges and hashes across host collations", () => {
    const fixture = pureFixture(part => {
      const executions = part.records.flatMap(record => record.payload.kind === "execution" ? [record.payload] : []);
      for (const execution of executions) execution.native_asset_id = "Aa";
      const cost = executions[0].costs.find(cost => cost.kind === "operating")!;
      cost.asset_id = "Aa";
      cost.amount_raw = "1";
      cost.price_per_raw_unit = executions[0].native_price;
    });
    function replay(locale: string) {
      const collator = new Intl.Collator(locale);
      const compare = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (this: string, other: string) {
        return collator.compare(this, other);
      });
      try {
        const { canonical: cell, fit } = training(fixture);
        return { cell, summary: summarizeCell(fixture.registration, cell, fit).summary };
      } finally {
        compare.mockRestore();
      }
    }
    const us = replay("en-US"), dk = replay("da-DK");
    expect(us.cell.balances.map(balance => balance.asset_id)).toEqual(["Aa", "ordinary-base", "stock-quote"]);
    expect(us.summary.aggregate_charges.filter(cost => cost.kind === "operating").map(cost => cost.asset_id))
      .toEqual(["Aa", "stock-quote"]);
    expect(dk).toEqual(us);
  });

  it("pins the immutable registration and rejects changes to thresholds, family, assets and record counts", () => {
    const fixture = pureFixture(), registration = clone(fixture.registration);
    expect(validateRegistration(registration, fixture.dataset)).toEqual(registration);
    expect(() => validateRegistration({ ...registration, activation: true }, fixture.dataset)).toThrow();
    expect(() => validateRegistration({ ...registration, implementation_version: "historical-evaluation-kernel.v1" }, fixture.dataset)).toThrow();
    expect(() => validateRegistration({ ...registration, implementation_version: "historical-evaluation-kernel.v2" }, fixture.dataset)).toThrow();
    expect(() => validateRegistration({ ...registration, implementation_version: "historical-evaluation-kernel.v3" }, fixture.dataset)).toThrow();
    expect(() => validateRegistration({ ...registration, risk_day_rule: "post-attempt-equity" }, fixture.dataset)).toThrow();
    expect(() => validateRegistration({ ...registration, risk: { ...registration.risk, target_weight_bps: 6000 } }, fixture.dataset)).toThrow();
    expect(() => validateRegistration({ ...registration, inference: { ...registration.inference, family: registration.inference.family.slice(1) } }, fixture.dataset)).toThrow();
    expect(() => validateRegistration({ ...registration, assets: [...registration.assets].reverse() }, fixture.dataset)).toThrow("HISTORICAL_REGISTRATION_MISMATCH");
    expect(() => validateRegistration({ ...registration, partition_record_counts: [1, 1, 1] }, fixture.dataset)).toThrow("HISTORICAL_REGISTRATION_MISMATCH");
    expect(() => validateRegistration({ ...registration, source_manifest_hash: hash("another-source") }, fixture.dataset)).toThrow("HISTORICAL_REGISTRATION_MISMATCH");
  });

  it("preallocates all36 cells and charges both native entries plus bounded summaries and inference", () => {
    const fixture = pureFixture(), cells = createCells(fixture.registration, fixture.dataset);
    const estimate = estimateWorkAndBytes(fixture.registration, fixture.dataset);
    expect(cells).toHaveLength(36);
    expect(new Set(cells.map(cell => cell.id)).size).toBe(36);
    expect([...new Set(cells.map(cell => cell.arm))]).toEqual(HISTORICAL_ARMS);
    expect(cells.every(cell => cell.state === "pending" && cell.attempts.length === 0)).toBe(true);
    expect(estimate.decision_chunks).toBe(144);
    expect(estimate.summary_chunks).toBe(36);
    expect(estimate.prepared_work).toBeGreaterThan(estimate.decision_chunks * estimate.native_overhead);
    expect(estimate.total_work).toBe(estimate.prepared_work + estimate.compute_work + 4096);
    expect(estimate.total_work).toBeLessThanOrEqual(20_000_000);
    expect(estimate.reserved_bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(estimate.decision_chunk_work).toBeLessThanOrEqual(4096);
    expect(estimate.inference_chunk_work).toBeLessThanOrEqual(4096);
    expect(() => estimateWorkAndBytes({ ...fixture.registration, trailing_offsets_ms: Array.from({ length: 32 }, (_, index) => index + 1) }, fixture.dataset))
      .toThrow("HISTORICAL_JOINT_RESOURCE_LIMIT");
  });

  it("retains the refused first attempt in training fit and resumes exact serialized cursors", () => {
    const fixture = pureFixture(), { cells, canonical, fit } = training(fixture);
    expect(canonical.attempts[0]).toMatchObject({ outcome: "refused", reason: "HISTORICAL_FEATURE_OUTSIDE_PARTITION", achieved_base_weight_bps: 0 });
    expect(fit.samples).toHaveLength(4);
    expect(fit.samples[0].outcome).toBe("refused");
    expect(fit.target_weight_bps).toBe(Math.floor(canonical.attempts.reduce((total, attempt) => total + attempt.achieved_base_weight_bps!, 0) / 4));
    const initial = cells.find(cell => cell.id === canonical.id)!, originalHash = hash(initial);
    const first = advanceCell(fixture.registration, fixture.dataset, fixture.records.get("train")!, initial, null);
    expect(hash(initial)).toBe(originalHash);
    const next = advanceCell(fixture.registration, fixture.dataset, fixture.records.get("train")!, first.cell, null);
    expect(advanceCell(fixture.registration, fixture.dataset, fixture.records.get("train")!, clone(first.cell), null)).toEqual(next);
    expect(advanceCell(fixture.registration, fixture.dataset, fixture.records.get("train")!, canonical, null)).toEqual({ cell: canonical,
      work: { version: "historical-work.v1", upperBound: 0, charged: 0 } });
  });

  it("uses the frozen training average as a static target and reports exposure mismatch", () => {
    const fixture = pureFixture(), { cells, fit } = training(fixture);
    expect(fit.status).toBe("frozen");
    const average = runCell(fixture, cells.find(cell => cell.partition === "calibration" && cell.stress_id === "fee1-min-delay500" && cell.arm === "training-average-exposure")!, fit);
    expect(average.attempts.filter(attempt => attempt.action === "target").every(attempt => attempt.target_weight_bps === fit.target_weight_bps)).toBe(true);
    const result = summarizeCell(fixture.registration, average, fit);
    expect(result.summary.target_mismatch_bps).toBe(result.summary.mean_base_weight_bps! - fit.target_weight_bps!);
    expect(result.work.upperBound).toBe(256 + 20 * fixture.registration.splits[1].decisions.length);
    expect(fit.scope).toBe("static-training-average-not-dynamic-matching");
  });

  it("keeps future execution facts separate from causal policy selection and records actual2000ms delay", () => {
    const available = pureFixture(), unavailable = pureFixture(part => {
      for (const record of part.records) if (record.payload.kind === "execution") record.payload.execution_available = false;
    });
    const a = training(available).canonical, b = training(unavailable).canonical;
    expect(a.attempts[2].action).toBe("target");
    expect(b.attempts[2].action).toBe(a.attempts[2].action);
    expect(a.attempts[2].outcome).toBe("filled");
    expect(b.attempts[2].outcome).toBe("no_fill");
    expect(a.attempts.every(attempt => attempt.actual_delay_ms === 2000)).toBe(true);
    expect(b.attempts[2].charges.some(charge => charge.kind === "native")).toBe(false);
  });

  it("does not revalue an existing fee liability from a later execution before it fills", () => {
    function replay(futureNativePrice: string) {
      return training(pureFixture(part => {
        const executions = part.records.filter(record => record.payload.kind === "execution");
        const first = executions[0].payload, later = executions[3];
        if (first.kind !== "execution" || later.payload.kind !== "execution") throw new Error("TEST_EXECUTION_REQUIRED");
        const fee = first.costs.find(cost => cost.kind === "operating")!;
        fee.asset_id = first.native_asset_id;
        fee.amount_raw = "1";
        fee.price_per_raw_unit = first.native_price;
        later.payload.decision_at_ms = first.decision_at_ms + 19_000;
        moveSourceClock(later, later.payload.decision_at_ms);
        later.payload.native_price = { numerator: futureNativePrice, denominator: "1" };
      })).canonical.attempts[2];
    }
    const baseline = replay("1"), changed = replay("1000000");
    expect(baseline.outcome).toBe("filled");
    expect(changed.outcome).toBe(baseline.outcome);
  });

  it("does not retroactively change earlier fills when a future fee-asset identity changes", () => {
    const baseline = training(pureFixture()).canonical;
    const changed = training(pureFixture(part => {
      const later = part.records.find(record => record.id.endsWith("-execution-3"));
      if (later?.payload.kind === "execution") later.payload.native_decimals = 8;
    })).canonical;
    const behavior = (cell: HistoricalCell) => cell.attempts.slice(0,3).map(a => ({
      action:a.action,target:a.target_weight_bps,outcome:a.outcome,fill_at_ms:a.fill_at_ms,
      charges:a.charges,balances:a.balances,comparable:a.comparable,
    }));
    expect(baseline.attempts[2].outcome).toBe("filled");
    expect(behavior(changed)).toEqual(behavior(baseline));
    expect(changed.attempts[3].costs_complete).toBe(false);
  });

  it("checks quote-leg eligibility again at fill and does not reuse its earlier permission", () => {
    const fixture = pureFixture(part => {
      const start = Math.min(...part.records.map(record => record.clocks.event_at_ms));
      for (const record of part.records)
        if (record.payload.kind === "eligibility" && record.payload.asset_id === "stock-quote") record.clocks.expires_at_ms = start + 22_000;
    });
    const { canonical } = training(fixture);
    expect(canonical.attempts[2]).toMatchObject({ action: "target", outcome: "no_fill", fill_at_ms: null });
    expect(canonical.attempts[2].balances.find(balance => balance.asset_id === "ordinary-base")?.raw).toBe("0");
    expect(canonical.attempts[2].charges.some(charge => charge.kind === "native")).toBe(false);
    expect(canonical.state).not.toBe("complete");
  });

  it("applies independent quote multipliers per raw unit and refuses missing multiplier evidence", () => {
    const scaled = pureFixture(part => {
      for (const record of part.records) if (record.payload.kind === "multiplier" && record.payload.asset_id === "stock-quote")
        record.payload.ratio = { numerator: "2", denominator: "1" };
    });
    const cell = createCells(scaled.registration, scaled.dataset)[0];
    const first = advanceCell(scaled.registration, scaled.dataset, scaled.records.get("train")!, cell, null).cell;
    expect(first.initial_equity).toEqual({ numerator: "20000", denominator: "1" });
    const missing = pureFixture(part => { part.records = part.records.filter(record => record.payload.kind !== "multiplier" || record.payload.asset_id !== "stock-quote"); });
    const incomplete = training(missing).canonical;
    expect(incomplete.state).toBe("incomparable");
    expect(incomplete.attempts.every(attempt => !attempt.comparable && attempt.net_equity === null)).toBe(true);
  });

  it("charges declared data/model/operating/failed costs once in their actual assets, including refusals", () => {
    const fixture = pureFixture(part => {
      for (const record of part.records) if (record.payload.kind === "execution") for (const cost of record.payload.costs) {
        cost.amount_raw = { data: "5", model: "7", operating: "11", failed_attempt: "13" }[cost.kind];
        if (cost.kind === "operating") { cost.asset_id = "fixture-native"; cost.price_per_raw_unit = record.payload.native_price; }
      }
    });
    const initial = createCells(fixture.registration, fixture.dataset)[0];
    const first = advanceCell(fixture.registration, fixture.dataset, fixture.records.get("train")!, initial, null).cell;
    expect(first.attempts[0].charges).toHaveLength(4);
    expect(first.balances.find(balance => balance.asset_id === "stock-quote")?.raw).toBe("99999975");
    expect(first.balances.find(balance => balance.asset_id === "fixture-native")?.raw).toBe("-11");
    const second = advanceCell(fixture.registration, fixture.dataset, fixture.records.get("train")!, first, null).cell;
    expect(second.attempts[1].outcome).toBe("held");
    expect(second.attempts[1].charges.map(charge => charge.kind)).toEqual(["data", "model", "operating"]);
    expect(second.balances.find(balance => balance.asset_id === "stock-quote")?.raw).toBe("99999963");
    expect(second.balances.find(balance => balance.asset_id === "fixture-native")?.raw).toBe("-22");
  });

  it("retains the first scheduled pre-cost equity when a refused attempt loses six percent", () => {
    const fixture = pureFixture(firstAttemptDataLoss), { canonical } = training(fixture);
    const opening = { numerator: "10000", denominator: "1" };
    expect(canonical.attempts[0]).toMatchObject({ outcome: "refused", day_opening_equity: opening,
      net_equity: { numerator: "9400", denominator: "1" } });
    expect(canonical.attempts[2]).toMatchObject({ action: "target", outcome: "no_fill", reason: "HISTORICAL_DAILY_RISK" });
    expect(canonical.attempts.every(attempt => hash(attempt.day_opening_equity) === hash(opening) &&
      attempt.day_opening_input_hash === canonical.attempts[0].day_opening_input_hash)).toBe(true);
    expect(canonical.balances.find(balance => balance.asset_id === "ordinary-base")?.raw).toBe("0");
    expect(canonical.attempts.every(attempt => new TextEncoder().encode(JSON.stringify(attempt)).byteLength <= 3072)).toBe(true);
    for (const index of [0, 1]) {
      const corrupted = clone(canonical), attempt = corrupted.attempts[index];
      if (index === 0) attempt.decision_input_hash = hash("changed-opening-input");
      else attempt.day_opening_equity = { numerator: "9400", denominator: "1" };
      const { attempt_hash: ignored, ...body } = attempt;
      attempt.attempt_hash = hash(body);
      expect(() => advanceCell(fixture.registration, fixture.dataset, fixture.records.get("train")!, corrupted, null))
        .toThrow(index === 0 ? "HISTORICAL_DAILY_OPENING_CHANGED" : "Invalid input");
    }
  });

  it("starts each UTC day at its first scheduled pre-cost portfolio value", () => {
    const nextDay = (Math.floor(TRUSTED_RESEARCH_FIXTURE_TIME / DAY_MS) + 1) * DAY_MS;
    const shift = nextDay - 15000 - TRUSTED_RESEARCH_FIXTURE_TIME;
    const fixture = pureFixture(part => {
      firstAttemptDataLoss(part);
      for (const record of part.records) {
        const clock = record.clocks;
        record.clocks = { event_at_ms: clock.event_at_ms + shift,
          asserted_first_seen_at_ms: clock.asserted_first_seen_at_ms === null ? null : clock.asserted_first_seen_at_ms + shift,
          historical_first_available_at_ms: clock.historical_first_available_at_ms === null ? null : clock.historical_first_available_at_ms + shift,
          available_at_ms: clock.available_at_ms === null ? null : clock.available_at_ms + shift,
          effective_from_ms: clock.effective_from_ms + shift, expires_at_ms: clock.expires_at_ms + shift };
        if (record.payload.kind === "execution") {
          record.payload.decision_at_ms += shift; record.payload.fill_at_ms += shift;
        }
      }
    }), { canonical } = training(fixture);
    const [first, second, third, fourth] = canonical.attempts;
    expect(first.decision_at_ms).toBe(nextDay - 15000);
    expect(second.risk_day).toBe(first.risk_day);
    expect(third.risk_day).toBe(first.risk_day + 1);
    expect(third.decision_at_ms).toBe(nextDay + 5000);
    expect(first.day_opening_equity).toEqual({ numerator: "10000", denominator: "1" });
    expect(second.day_opening_input_hash).toBe(first.day_opening_input_hash);
    expect(third).toMatchObject({ day_opening_equity: { numerator: "9400", denominator: "1" },
      action: "target", outcome: "filled" });
    expect(third.day_opening_input_hash).not.toBe(first.day_opening_input_hash);
    expect(fourth.day_opening_equity).toEqual(third.day_opening_equity);
    expect(fourth.day_opening_input_hash).toBe(third.day_opening_input_hash);
  });

  it("checks the prospective fill-valued turnover before an adverse fill crosses the daily limit", () => {
    const fixture = pureFixture(part => {
      withoutExecutionCosts(part);
      const start = Math.min(...part.records.map(record => record.clocks.event_at_ms));
      const samples = part.records.filter(record => record.payload.kind === "mark" && record.payload.asset_id === "ordinary-base");
      for (const [index, sample] of samples.entries()) {
        if (sample.payload.kind !== "mark") throw new Error("TEST_MARK_REQUIRED");
        moveSourceClock(sample, start + 2000 + index * 10000);
        sample.payload.price = { numerator: String([102, 102, 98, 102][index]), denominator: "1" };
        sample.revision = index * 2 + 1;
        sample.parent_id = index ? `${samples[index - 1].id}-decision` : null;
        const decision = clone(sample);
        decision.id = `${sample.id}-decision`; decision.source_event_id = decision.id;
        decision.revision = index * 2 + 2; decision.parent_id = sample.id;
        moveSourceClock(decision, start + 3000 + index * 10000);
        if (decision.payload.kind !== "mark") throw new Error("TEST_MARK_REQUIRED");
        decision.payload.price = { numerator: "100", denominator: "1" };
        part.records.push(decision);
      }
      const executions = part.records.filter(record => record.payload.kind === "execution");
      for (const [index, execution] of executions.entries()) {
        if (execution.payload.kind !== "execution") throw new Error("TEST_EXECUTION_REQUIRED");
        execution.payload.decision_at_ms = start + 3000 + index * 10000;
        execution.payload.fill_at_ms = execution.payload.decision_at_ms + 2000;
        execution.payload.base_price = index === 3 ? { numerator: "201", denominator: "2" } : { numerator: "100", denominator: "1" };
        moveSourceClock(execution, execution.payload.fill_at_ms);
      }
      part.records.sort((a, b) => (a.clocks.available_at_ms ?? Number.MAX_SAFE_INTEGER) -
        (b.clocks.available_at_ms ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));
    }), input = clone(fixture.registration);
    input.trailing_offsets_ms = [1000]; input.max_leg_skew_ms = 60000;
    for (const split of input.splits) split.decisions = [3000, 13000, 23000, 33000].map(offset => split.start_ms + offset);
    fixture.registration = validateRegistration(input, fixture.dataset);
    const initial = createCells(fixture.registration, fixture.dataset).find(cell => cell.partition === "train" &&
      cell.stress_id === "fee1-min-delay500" && cell.arm === "price-flow-only")!;
    const completed = runCell(fixture, initial);
    expect(completed.attempts.map(attempt => attempt.outcome)).toEqual(["filled", "filled", "filled", "no_fill"]);
    expect(completed.attempts.slice(0, 3).map(attempt => attempt.turnover_value))
      .toEqual(Array.from({ length: 3 }, () => ({ numerator: "2500", denominator: "1" })));
    expect(completed.attempts[3]).toMatchObject({ action: "target", reason: "HISTORICAL_DAILY_RISK", turnover_value: ZERO,
      day_opening_equity: { numerator: "10000", denominator: "1" } });
    expect(completed.balances.find(balance => balance.asset_id === "ordinary-base")?.raw).toBe("25000000");
    expect(completed.balances.find(balance => balance.asset_id === "stock-quote")?.raw).toBe("75000000");
  });

  it("keeps missing and duplicate cost categories incomparable instead of substituting zero", () => {
    for (const duplicate of [false, true]) {
      const fixture = pureFixture(part => {
        for (const record of part.records) if (record.payload.kind === "execution") {
          if (duplicate) record.payload.costs[1] = clone(record.payload.costs[0]);
          else record.payload.costs = record.payload.costs.filter(cost => cost.kind !== "model");
        }
      });
      const { canonical, fit } = training(fixture);
      expect(canonical.attempts.every(attempt => !attempt.costs_complete && !attempt.comparable)).toBe(true);
      expect(summarizeCell(fixture.registration, canonical, fit).summary.net_equity).toBeNull();
    }
  });

  it("selects only strictly earlier semantic donors from the same partition and includes all event clusters", () => {
    const fixture = pureFixture(), { cells, fit } = training(fixture);
    const donor = runCell(fixture, cells.find(cell => cell.partition === "final" && cell.stress_id === "fee1-min-delay500" && cell.arm === "earlier-semantic-donor")!, fit);
    for (const attempt of donor.attempts) if (attempt.donor_at_ms !== null) {
      expect(attempt.donor_at_ms).toBeLessThan(attempt.decision_at_ms);
      expect(attempt.donor_at_ms).toBeGreaterThanOrEqual(fixture.registration.splits[2].start_ms);
    }
    expect(donor.attempts[2].cluster_ids.length).toBeGreaterThan(1);
  });

  it("rejects a changed serialized record before computation and refuses cross-partition inputs", () => {
    const fixture = pureFixture(), cell = createCells(fixture.registration, fixture.dataset)[0];
    const records = clone(fixture.records.get("train")!); records[0].source_id = "another-source";
    expect(() => advanceCell(fixture.registration, fixture.dataset, records, cell, null)).toThrow("HISTORICAL_RECORD_MISMATCH");
    expect(() => advanceCell(fixture.registration, fixture.dataset, fixture.records.get("final")!, cell, null)).toThrow("HISTORICAL_RECORD_MISMATCH");
  });

  it("refuses a trailing baseline mark from before the partition start", () => {
    // Both legs publish their second final mark 2.5 s late, so the trailing cuts of decision 1 still select the first marks.
    const base = pureFixture(part => {
      if (part.partition !== "final") return;
      for (const record of part.records) if (record.id.endsWith("-mark-1")) {
        const late = record.clocks.event_at_ms + 2500;
        record.clocks = { ...record.clocks, historical_first_available_at_ms: late, available_at_ms: late };
      } else if (record.payload.kind === "execution") {
        // Keep one execution fact per decision of the shifted split below.
        record.payload.decision_at_ms += 3000; record.payload.fill_at_ms += 3000;
        moveSourceClock(record, record.clocks.event_at_ms + 3000);
      }
    });
    // The final split opens 3 s after those first marks, so they predate it.
    const { manifest_hash: _manifest, ...body } = clone(base.dataset);
    body.intervals[2] = { ...body.intervals[2], start_ms: body.intervals[2].start_ms + 3000 };
    const dataset = researchDatasetSchema.parse({ ...body, manifest_hash: hash(body) });
    const fixture = { ...base, dataset, registration: validateRegistration(fixtureHistoricalRegistration(dataset), dataset) };
    const split = fixture.registration.splits[2], records = fixture.records.get("final")!;
    const trailing = split.decisions[1] - Math.max(...fixture.registration.trailing_offsets_ms);
    const firstMarks = records.filter(record => record.id.endsWith("-mark-0"));
    expect(firstMarks).toHaveLength(2);
    for (const mark of firstMarks) expect(mark.clocks.event_at_ms).toBeLessThan(split.start_ms);
    for (const mark of records.filter(record => record.id.endsWith("-mark-1"))) {
      expect(mark.clocks.event_at_ms).toBeGreaterThanOrEqual(split.start_ms);
      expect(mark.clocks.available_at_ms).toBeGreaterThan(trailing);
      expect(mark.clocks.available_at_ms).toBeLessThanOrEqual(split.decisions[1]);
    }
    const cells = createCells(fixture.registration, fixture.dataset);
    for (const arm of ["price-flow-only", "quote-residual"]) {
      const cell = runCell(fixture, cells.find(value => value.partition === "final" && value.stress_id === "fee1-min-delay500" && value.arm === arm)!);
      // Decision 0 already refuses its own current marks; decision 1 averaged the pre-partition marks into its baseline.
      for (const index of [0, 1]) {
        expect(cell.attempts[index].reason).toBe("HISTORICAL_FEATURE_OUTSIDE_PARTITION");
        expect(cell.attempts[index].feature_hash).toBeNull();
      }
      // Later decisions keep a baseline that lies inside the split.
      expect(cell.attempts[2].feature_hash).not.toBeNull();
    }
  });

  it("refuses semantic evidence from before the partition start", () => {
    // The first final marks and flow move inside the shifted split; semantic-0 stays before it.
    const base = pureFixture(part => {
      if (part.partition !== "final") return;
      const start = Math.min(...part.records.map(record => record.clocks.event_at_ms));
      for (const record of part.records) {
        if (record.id.endsWith("-mark-0") || record.id === "final-flow-0") moveSourceClock(record, start + 3000);
        else if (record.id === "final-semantic-correction") {
          moveSourceClock(record, start + 15000);
          if (record.payload.kind === "semantic") record.payload.direction = 1;
        } else if (record.payload.kind === "execution") {
          record.payload.decision_at_ms += 3000; record.payload.fill_at_ms += 3000;
          moveSourceClock(record, record.clocks.event_at_ms + 3000);
        }
      }
    });
    // The final split opens 3 s after semantic-0, so that record predates it.
    const { manifest_hash: _manifest, ...body } = clone(base.dataset);
    body.intervals[2] = { ...body.intervals[2], start_ms: body.intervals[2].start_ms + 3000 };
    const dataset = researchDatasetSchema.parse({ ...body, manifest_hash: hash(body) });
    const fixture = { ...base, dataset, registration: validateRegistration(fixtureHistoricalRegistration(dataset), dataset) };
    const split = fixture.registration.splits[2], records = fixture.records.get("final")!;
    const stale = records.find(record => record.id === "final-semantic-0")!;
    expect(stale.clocks.event_at_ms).toBeLessThan(split.start_ms);
    expect(stale.clocks.available_at_ms).toBeLessThan(split.start_ms);
    const correction = records.find(record => record.id === "final-semantic-correction")!;
    expect(correction.clocks.event_at_ms).toBeGreaterThanOrEqual(split.start_ms);
    const cells = createCells(fixture.registration, fixture.dataset);
    const sentiment = runCell(fixture, cells.find(value => value.partition === "final" && value.stress_id === "fee1-min-delay500" && value.arm === "sentiment-flow")!);
    // Decision 1 still selects pre-partition semantic-0; its cluster must not reach the attempt either.
    expect(sentiment.attempts[1].reason).toBe("HISTORICAL_FEATURE_OUTSIDE_PARTITION");
    expect(sentiment.attempts[1].feature_hash).toBeNull();
    expect(sentiment.attempts[1].cluster_ids).not.toContain("final-cluster-0");
    expect(sentiment.attempts[0].cluster_ids).not.toContain("final-cluster-0");
    // Decision 2 selects the in-split correction instead, so features compute again.
    expect(sentiment.attempts[2].feature_hash).not.toBeNull();
    expect(sentiment.attempts[2].cluster_ids).toContain("final-cluster-0");
    const donor = runCell(fixture, cells.find(value => value.partition === "final" && value.stress_id === "fee1-min-delay500" && value.arm === "earlier-semantic-donor")!);
    expect(donor.attempts[1].reason).toBe("HISTORICAL_FEATURE_OUTSIDE_PARTITION");
    expect(donor.attempts[1].feature_hash).toBeNull();
    // Arms that never consume sentiment still compute, but the pre-split cluster stays out of their grouping.
    const priceFlow = runCell(fixture, cells.find(value => value.partition === "final" && value.stress_id === "fee1-min-delay500" && value.arm === "price-flow-only")!);
    expect(priceFlow.attempts[1].feature_hash).not.toBeNull();
    expect(priceFlow.attempts[1].cluster_ids).not.toContain("final-cluster-0");
    expect(priceFlow.attempts[1].cluster_ids).toContain("final-cluster-1");
  });
});

function serializedInferenceFixture(dependence: "declared-fixture-stationary-blocks-exchangeable-clusters" | "unavailable" =
  "declared-fixture-stationary-blocks-exchangeable-clusters") {
  const fixture = pureFixture(part => {
    const start = Math.min(...part.records.map(record => record.clocks.event_at_ms));
    part.records = part.records.filter(record => record.clocks.available_at_ms === start ||
      record.payload.kind === "execution" && record.payload.decision_at_ms === start);
  }), input = clone(fixture.registration);
  input.splits[0].decisions = [input.splits[0].start_ms]; input.splits[1].decisions = [input.splits[1].start_ms];
  input.splits[2].decisions = Array.from({ length: 20 }, (_, index) => input.splits[2].start_ms + index * 3000);
  input.inference.chronological_block_decisions = 1;
  input.inference.dependence = dependence;
  const registration = validateRegistration(historicalRegistrationSchema.parse(input), fixture.dataset);
  const cells = createCells(registration, fixture.dataset).map(cell => {
    const split = registration.splits.find(value => value.partition === cell.partition)!;
    const complete = cell.partition !== "final" || cell.stress_id === "fee1-min-delay500" && ["sentiment-flow", "price-flow-only"].includes(cell.arm);
    let equity = { numerator: "1000", denominator: "1" };
    const openingInputHash = hash({ rule: registration.risk_day_rule, registration_hash: hash(registration), at: split.decisions[0],
      risk_day: Math.floor(split.decisions[0] / DAY_MS), balances: cell.balances,
      decision_input_hash: hash({ cell: cell.id, at: split.decisions[0], stage: "decision" }), equity });
    const attempts = split.decisions.map((at, index) => {
      const change = cell.arm === "sentiment-flow" ? rational(1n, 1000n) : ZERO;
      equity = mul(equity, add(ONE, change));
      const body = { index, decision_id: hash({ cell: cell.id, index, at }), decision_at_ms: at, feature_at_ms: at,
        donor_at_ms: null, fill_at_ms: null, score_at_ms: at + registration.label_horizon_ms, actual_delay_ms: 2000,
        risk_day: Math.floor(at / 86400000), day_opening_equity: { numerator: "1000", denominator: "1" },
        day_opening_input_hash: openingInputHash, decision_input_hash: hash({ cell: cell.id, at, stage: "decision" }),
        outcome: complete ? "held" : "failed", reason: complete ? "SYNTHETIC_SERIES" : "SYNTHETIC_INCOMPARABLE",
        action: "hold", target_weight_bps: null, achieved_base_weight_bps: 0, cluster_ids: [`event-${index}`],
        feature_hash: hash({ index }), causal_input_hash: hash({ index }), fill_input_hash: null, score_input_hash: hash({ index }),
        cost_input_hash: hash({ index }), input_hash: hash({ cell: cell.id, index }), comparable: complete, costs_complete: complete,
        valuation_complete: complete, net_equity: complete ? equity : null, period_return: complete ? change : null,
        turnover_value: ZERO, balances: cell.balances, charges: [] };
      return historicalAttemptSchema.parse({ ...body, attempt_hash: hash(body) });
    });
    return historicalCellSchema.parse({ ...cell, state: complete ? "complete" : "incomparable", reason: complete ? null : "SYNTHETIC_INCOMPARABLE",
      cursor: attempts.length, partition_input_hash: hash({ partition: cell.partition }), initial_equity: { numerator: "1000", denominator: "1" }, attempts });
  });
  const canonical = cells.find(cell => cell.partition === "train" && cell.stress_id === "fee1-min-delay500" && cell.arm === "sentiment-flow")!;
  const fit = freezeFit(registration, [canonical], canonical.partition_input_hash!);
  return { fixture, registration, cells, fit };
}

function replaceAttempt(cell: HistoricalCell, index: number, change: Partial<HistoricalCell["attempts"][number]>) {
  const { attempt_hash: _, ...prior } = cell.attempts[index], body = { ...prior, ...change };
  cell.attempts[index] = historicalAttemptSchema.parse({ ...body, attempt_hash: hash(body) });
}

describe("synthetic resampling mechanics without inference or economic qualification", () => {
  it("retains every observation in transitively overlapping whole-event clusters", () => {
    const { registration, cells } = serializedInferenceFixture();
    for (const cell of cells.filter(value => value.partition === "final")) for (let i = 0; i < cell.attempts.length; i++)
      replaceAttempt(cell, i, { cluster_ids: i ? [`event-${i}`, `event-${i - 1}`].sort() : ["event-0"] });
    const result = advanceInference(registration, cells, createInference(registration, cells));
    expect(result.state.results[0]).toMatchObject({ status: "unavailable", observations: 20, blocks: 20, clusters: 1,
      reason: "HISTORICAL_INSUFFICIENT_DEPENDENCE_UNITS", conservative_p: null, inference_qualification: "unavailable" });
  });

  it("resumes a serialized deterministic resampling slice without changing the series", () => {
    const { registration, cells } = serializedInferenceFixture(), initial = createInference(registration, cells);
    const first = advanceInference(registration, cells, initial);
    expect(first.state.replicate).toBeGreaterThan(1);
    expect(initial.replicate).toBe(0);
    expect(advanceInference(registration, cells, clone(first.state))).toEqual(advanceInference(registration, cells, first.state));
    expect(first.state.block.lower.length).toBeLessThanOrEqual(52);
    expect(first.state.cluster.upper.length).toBeLessThanOrEqual(52);
  });

  it("uses1999 null-centered replicates, defined intervals and full-family Holm without dropping missing contrasts", () => {
    const { registration, cells, fit, fixture } = serializedInferenceFixture();
    let inference: HistoricalInference = createInference(registration, cells), steps = 0;
    const overhead = estimateWorkAndBytes(registration, fixture.dataset).native_overhead;
    while (!["complete", "unavailable"].includes(inference.state) && steps++ < 3000) {
      const next = advanceInference(registration, cells, inference);
      expect(next.work.charged).toBe(next.work.upperBound);
      expect(next.work.upperBound + overhead).toBeLessThanOrEqual(4096);
      inference = clone(next.state);
    }
    expect(steps).toBeLessThan(3000);
    expect(inference.results.map(result => result.id)).toEqual(HISTORICAL_FAMILY);
    const first = inference.results[0];
    expect(first).toMatchObject({ status: "descriptive", observations: 20, blocks: 20, clusters: 20,
      observed_mean: { numerator: "1", denominator: "1000" },
      block_p: { numerator: "1", denominator: "2000" }, cluster_p: { numerator: "1", denominator: "2000" },
      holm_adjusted_p: { numerator: "1", denominator: "200" }, inference_qualification: "unavailable", economic_claim: "unavailable" });
    expect(first.conservative_union).toEqual({ low: { numerator: "1", denominator: "1000" }, high: { numerator: "1", denominator: "1000" } });
    expect(inference.state).toBe("unavailable");
    expect(inference.results.filter(result => result.status === "unavailable")).toHaveLength(9);
    const summaries = cells.map(cell => summarizeCell(registration, cell, fit).summary);
    const report = summarize(registration, cells, fit, inference, summaries);
    expect(report).toMatchObject({ family_complete: false, mechanical_success: false, economic_claim: "unavailable", live_execution_available: false,
      stress_attribution: "coupled-fee-and-minimum-delay-not-factorial" });
    expect(report.cells).toHaveLength(36);
    expect(report.qualification).toEqual(RESEARCH_FIXTURE_QUALIFICATION);
    expect(() => summarize(registration, cells, fit, inference, summaries.slice(1))).toThrow("HISTORICAL_SUMMARY_MISMATCH");
    const forged = summaries.map((summary, index) => index ? summary :
      { ...summary, coverage_bps: summary.coverage_bps === 10000 ? 0 : 10000 });
    expect(() => summarize(registration, cells, fit, inference, forged)).toThrow("HISTORICAL_SUMMARY_MISMATCH");
  }, 120_000);

  it("makes undeclared dependence unavailable and keeps the registered family unchanged", () => {
    const { registration, cells } = serializedInferenceFixture("unavailable");
    const next = advanceInference(registration, cells, createInference(registration, cells));
    expect(next.state.results[0]).toMatchObject({ status: "unavailable", reason: "HISTORICAL_DEPENDENCE_UNAVAILABLE",
      conservative_p: null, inference_qualification: "unavailable", economic_claim: "unavailable" });
    expect(registration.inference.family).toEqual(HISTORICAL_FAMILY);
  });
});

describe("superseded revision availability", () => {
  it("resolves when a selected revision supersedes one with unknown first availability", () => {
    const fixture = pureFixture(part => {
      for (const record of part.records) {
        if (record.id.endsWith("ordinary-base-mark-0"))
          record.clocks = { ...record.clocks, historical_first_available_at_ms: null, available_at_ms: null };
      }
    });
    // At +10s the second mark revision is available and selected; the first
    // revision's unknown availability must not refuse the whole cut.
    const result = resolveResearchRecords(fixture.dataset, fixture.records.get("train")!,
      TRUSTED_RESEARCH_FIXTURE_TIME + 10_000);
    expect(result.status).toBe("resolved");
    expect(result.reason).toBeNull();
  });

  it("resolves when a not-yet-effective revision has unknown first availability", () => {
    const fixture = pureFixture(part => {
      for (const record of part.records) {
        if (record.id.endsWith("ordinary-base-mark-1"))
          record.clocks = { ...record.clocks, historical_first_available_at_ms: null, available_at_ms: null,
            effective_from_ms: record.clocks.effective_from_ms + 10_000 };
      }
    });
    // At +10s the first mark revision is the effective evidence; the second
    // revision only takes effect at +20s, so its unknown first availability
    // cannot refuse this cut (a known availability at +15s would be skipped).
    const result = resolveResearchRecords(fixture.dataset, fixture.records.get("train")!,
      TRUSTED_RESEARCH_FIXTURE_TIME + 10_000);
    expect(result.status).toBe("resolved");
    expect(result.reason).toBeNull();
  });
});

describe("issuer evidence agreement", () => {
  it("requires ordinary issuer evidence to agree with the asset terms", () => {
    const fixture = pureFixture(part => {
      for (const { payload } of part.records) {
        if (payload.kind === "issuer" && payload.applicability === "ordinary_inapplicable")
          payload.terms_version = "fixture-terms-v1";
      }
    });
    const result = resolveResearchRecords(fixture.dataset, fixture.records.get("train")!,
      TRUSTED_RESEARCH_FIXTURE_TIME);
    expect(result.status).toBe("refused");
    expect(result.reason).toBe("RESEARCH_ISSUER_UNAVAILABLE");
  });
});

describe("byte-exhausted attempted fills", () => {
  it("retains fill evidence when a real kernel attempt exhausts its byte slot", () => {
    const fixture = pureFixture(part => {
      const seed = part.records.find(record => record.id.endsWith("-semantic-2"))!;
      for (let i = 0; i < 2; i++) {
        const extra = clone(seed);
        extra.id = `${part.partition}-extra-semantic-${i}`;
        extra.lineage = extra.id;
        extra.source_event_id = extra.id;
        if (extra.payload.kind === "semantic") {
          extra.payload.cluster_id = extra.id;
          extra.payload.origin_id = extra.id;
          extra.payload.independence_group = extra.id;
        }
        part.records.push(extra);
      }
      for (const record of part.records) {
        if (record.payload.kind === "semantic")
          record.payload.cluster_id = record.payload.cluster_id.padEnd(160, "x");
        if (record.payload.kind === "execution")
          record.payload.native_asset_id = "native".padEnd(160, "x");
      }
    });
    let cell = createCells(fixture.registration, fixture.dataset).find(cell =>
      cell.partition === "train" && cell.arm === "sentiment-flow" &&
      cell.stress_id === "fee1-min-delay500")!;
    for (let i = 0; i < 3; i++)
      cell = advanceCell(fixture.registration, fixture.dataset,
        fixture.records.get("train")!, cell, null).cell;
    expect(cell.state).toBe("failed");
    expect(cell.attempts[2]).toMatchObject({
      outcome: "failed", reason: "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED",
      action: "refuse", actual_delay_ms: 2000,
    });
    expect(cell.attempts[2].fill_input_hash).not.toBeNull();
    expect(cell.attempts[2].cost_input_hash).not.toBeNull();
  });
});
