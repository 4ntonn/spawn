// Synthetic, deterministic independent oracle for the public offline helpers.
// No schemas, native authority, live data, numerical portfolio or inference claim.
import test from "node:test";
import assert from "node:assert/strict";
import { assertPaperData, selectPaperAdmissionQuote, selectPaperFillObservation } from "../src/trading/paper-input-boundary.mjs";
import { historicalFactKnownAt, historicalExecutionKnownAt, historicalNativeIdentityAgrees } from "../src/trading/historical-clock.mjs";

function generator(seed) {
  let state = seed >>> 0;
  return (n) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
}
const repetitions = 4096;

// Single-pass oracle with explicit ordinal comparison instead of sorting.
function choose(rows, eligible, newer) {
  let best = null;
  for (const row of rows) {
    if (!eligible(row)) continue;
    if (best === null || (newer ? row.available_at_ms > best.available_at_ms : row.available_at_ms < best.available_at_ms) ||
        (row.available_at_ms === best.available_at_ms && row.quote_id < best.quote_id)) best = row;
  }
  return best;
}
test("4096 independently ranked fixture sets preserve decision and first-fill selection under permutation", () => {
  const next = generator(0x9c50f1);
  let admissions = 0, fills = 0;
  for (let i = 0; i < repetitions; i++) {
    const at = 100, latency = next(4) + 1;
    const decision = { action: next(2) ? "buy" : "sell", stock_raw_units: String(1 + next(3)) };
    const snapshot = { snapshot_id: "s" };
    const rows = Array.from({ length: 16 }, (_, j) => {
      const available = 96 + next(13);
      return { quote_id: `${["A", "Z", "_", "a"][next(4)]}${j.toString().padStart(2, "0")}`, available_at_ms: available,
        observed_at_ms: available - next(4), snapshot_id: next(4) ? "s" : "other",
        side: next(2) ? "buy" : "sell", stock_raw_units: String(1 + next(3)) };
    });
    const input = { decision_at_ms: at, snapshot, quote_observations: rows };
    const matches = (q) => q.snapshot_id === snapshot.snapshot_id && q.side === decision.action && q.stock_raw_units === decision.stock_raw_units;
    const admitted = choose(rows, (q) => matches(q) && Math.max(q.available_at_ms, q.observed_at_ms) <= at, true);
    assert.deepEqual(selectPaperAdmissionQuote(input, decision), admitted, `admission ${i}`);
    assert.deepEqual(selectPaperAdmissionQuote({ ...input, quote_observations: [...rows].reverse() }, decision), admitted, `reversed admission ${i}`);
    if (admitted) {
      admissions++;
      const fill = choose(rows, (q) => matches(q) && q.available_at_ms - at >= latency && q.observed_at_ms - at >= latency, false);
      assert.deepEqual(selectPaperFillObservation(input, admitted, latency), fill, `fill ${i}`);
      assert.deepEqual(selectPaperFillObservation({ ...input, quote_observations: [...rows].reverse() }, admitted, latency), fill, `reversed fill ${i}`);
      if (fill) fills++;
    }
  }
  assert(admissions > 0 && admissions < repetitions && fills > 0 && fills < admissions);
  console.log(`oracle: ${repetitions} quote sets, ${admissions} admissions, ${fills} fills`);
});

// Independent interval interpretation: intersection of four knowledge clocks,
// expiry and sealed local availability. Unknown first availability is empty.
function interval(clock, seal) {
  if (clock.historical_first_available_at_ms === null || clock.available_at_ms === null ||
      Math.max(clock.recorded_at_ms, clock.locally_usable_at_ms) > seal) return null;
  return [Math.max(clock.event_at_ms, clock.historical_first_available_at_ms, clock.available_at_ms, clock.effective_from_ms), clock.expires_at_ms];
}
function includes(window, cut) { return window !== null && cut >= window[0] && cut < window[1]; }
function fact(next, fill) {
  const near = () => fill + next(17) - 8;
  return { payload: { kind: "execution", decision_at_ms: 100, fill_at_ms: fill, native_asset_id: "fee", native_decimals: 9 },
    clocks: { event_at_ms: near(), historical_first_available_at_ms: next(5) ? near() : null,
      available_at_ms: next(5) ? near() : null, effective_from_ms: near(), expires_at_ms: fill + next(31),
      recorded_at_ms: 990 + next(21), locally_usable_at_ms: 990 + next(21) } };
}
test("4096 generated execution records agree with interval intersection at both cuts", () => {
  const next = generator(0xc0a55e);
  let eligible = 0;
  for (let i = 0; i < repetitions; i++) {
    const decision = 100, fill = 96 + next(31), score = 105 + next(35), seal = 1000;
    const row = fact(next, fill);
    const window = interval(row.clocks, seal);
    const expected = decision < fill && fill <= score && includes(window, fill) && includes(window, score);
    if (expected) eligible++;
    assert.equal(historicalFactKnownAt(row.clocks, seal, score), includes(window, score), `score ${i}`);
    assert.equal(historicalFactKnownAt(row.clocks, seal, fill), includes(window, fill), `fill ${i}`);
    assert.equal(historicalExecutionKnownAt(row, seal, decision, score), expected, `execution ${i}`);
    assert.equal(historicalExecutionKnownAt(row, seal, decision + 1, score), false, `foreign decision ${i}`);
  }
  assert(eligible > 0 && eligible < repetitions);
  console.log(`oracle: ${repetitions} execution clock sets, ${eligible} eligible`);
});

test("4096 fee-identity perturbations obey the fill cutoff and ignore future conflicts", () => {
  const next = generator(0x819f25);
  const seal = 1000, fill = 120;
  const selected = { payload: { kind: "execution", decision_at_ms: 100, fill_at_ms: fill, native_asset_id: "fee", native_decimals: 9 },
    clocks: { event_at_ms: fill, historical_first_available_at_ms: fill, available_at_ms: fill, effective_from_ms: fill,
      expires_at_ms: 180, recorded_at_ms: 990, locally_usable_at_ms: 999 } };
  let conflicts = 0;
  for (let i = 0; i < repetitions; i++) {
    const row = fact(next, 112 + next(17));
    row.payload.native_decimals = next(2) ? 8 : 9;
    row.payload.native_asset_id = next(2) ? "other" : "fee";
    const conflict = includes(interval(row.clocks, seal), fill) &&
      (row.payload.native_asset_id !== selected.payload.native_asset_id || row.payload.native_decimals !== selected.payload.native_decimals);
    if (conflict) conflicts++;
    assert.equal(historicalNativeIdentityAgrees([selected, row], selected, seal), !conflict, `identity ${i}`);
    assert.equal(historicalNativeIdentityAgrees([row, selected], selected, seal), !conflict, `reversed identity ${i}`);
    row.clocks.historical_first_available_at_ms = fill + 1;
    assert.equal(historicalNativeIdentityAgrees([selected, row], selected, seal), true, `future identity ${i}`);
  }
  assert(conflicts > 0 && conflicts < repetitions);
  console.log(`oracle: ${repetitions} fee identity sets, ${conflicts} known conflicts`);
});

test("noncanonical keys cannot conceal sparse array data from JSON", () => {
  for (const key of ["0\n", "0\r", "0\u2028", "0\u2029", "00", "-0", "0.0", " 0", "0 "]) {
    const row = Array(1);
    row[key] = "discarded";
    assert.equal(JSON.stringify(row), "[null]");
    assert.throws(() => assertPaperData(row), /PAPER_OFFLINE_DATA_ONLY/, JSON.stringify(key));
  }
  assert.doesNotThrow(() => assertPaperData(["retained", null, { n: 1 }]));
});
