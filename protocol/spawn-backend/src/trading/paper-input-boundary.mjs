// Public offline paper boundary. Only plain data is accepted; this is not a JS sandbox.
const SOURCE = "fixture:spyx-v1";
const ACCOUNTING = "risk-accounting.v2";
const VERSION = "spawn.paper-trading.v1";
const MAX_NODES = 100000;
const MAX_DEPTH = 32;
const MAX_STRING = 4096;
const own = (value, key) => {
  const descriptor = value && typeof value === "object" && Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};
function check(condition, code) {
  if (!condition) throw new Error("PAPER_OFFLINE_" + code);
}

// Inspect descriptors before reading caller data; reject executable values,
// accessors and dangerous dictionary keys. Shared acyclic data is allowed.
export function assertPaperData(value) {
  let count = 0;
  const ancestors = new Set();
  function visit(v, depth) {
    check(++count <= MAX_NODES && depth <= MAX_DEPTH, "DATA_LIMIT");
    if (typeof v === "string") { check(v.length <= MAX_STRING, "DATA_LIMIT"); return; }
    if (v === null || typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v))) return;
    check(v && typeof v === "object" && !ancestors.has(v), "DATA_ONLY");
    const array = Array.isArray(v), proto = Object.getPrototypeOf(v);
    check(array ? proto === Array.prototype : proto === Object.prototype || proto === null, "DATA_ONLY");
    ancestors.add(v);
    const keys = Reflect.ownKeys(v);
    check(keys.length <= MAX_NODES - count + (array ? 1 : 0), "DATA_LIMIT");
    if (array) check(keys.length === v.length + 1 && v.length <= MAX_NODES, "DATA_ONLY");
    for (const key of keys) {
      if (array && key === "length") continue;
      check(typeof key === "string" && key.length <= MAX_STRING && !["__proto__", "constructor", "prototype"].includes(key), "DATA_ONLY");
      if (array) check(/^(0|[1-9][0-9]*)$/.test(key) && Number(key) < v.length, "DATA_ONLY");
      const descriptor = Object.getOwnPropertyDescriptor(v, key);
      check(descriptor && descriptor.enumerable && "value" in descriptor, "DATA_ONLY");
      visit(descriptor.value, depth + 1);
    }
    ancestors.delete(v);
  }
  visit(value, 0);
}
function strategy(value) {
  const d = own(value, "definition"), budget = own(d, "data_budget");
  check(d && own(d, "mode") === "paper" && own(d, "accounting_version") === ACCOUNTING &&
    budget && own(budget, "source_id") === SOURCE && own(budget, "endpoint") === "local/replay", "STRATEGY");
}
function mark(value) {
  check(value === null || (value && own(value, "source_id") === SOURCE), "MARK");
}
function quote(value) {
  check(value && own(value, "evidence_mode") === "fixture" && own(value, "source_id") === SOURCE, "QUOTE");
}
function snapshot(value) {
  check(value && own(value, "evidence_mode") === "fixture" && own(value, "source_id") === SOURCE &&
    own(value, "endpoint") === "local/replay", "SNAPSHOT");
  mark(own(value, "mark"));
}
function replay(value) {
  check(value && Array.isArray(value.quote_observations) && value.quote_observations.length <= 16, "REPLAY");
  snapshot(value.snapshot);
  for (const q of value.quote_observations) quote(q);
}
export function assertPaperStrategyBoundary(value) { assertPaperData(value); strategy(value); }
export function assertPaperPortfolioBoundary(value) {
  assertPaperData(value);
  check(value && own(value, "mode") === "paper" && own(value, "version") === VERSION && own(value, "accounting_version") === ACCOUNTING, "PORTFOLIO");
  strategy(own(value, "strategy"));
  mark(own(value, "last_mark"));
  check(value.reservations && !Array.isArray(value.reservations) && typeof value.reservations === "object", "RESERVATIONS");
}
export function assertPaperReplayBoundary(value) { assertPaperData(value); replay(value); }
export function assertPaperQuoteBoundary(value) { assertPaperData(value); quote(value); }
export function assertPaperSnapshotBoundary(value) { assertPaperData(value); snapshot(value); }
export function assertPaperAttemptId(value) {
  check(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value) &&
    !["constructor", "prototype"].includes(value) && !/\s/.test(value), "ATTEMPT_ID");
}
export function assertPaperAttemptBoundary(value) {
  assertPaperData(value);
  check(value && own(value, "mode") === "paper" && own(value, "source") === "fixture", "ATTEMPT");
  assertPaperAttemptId(value.attempt_id);
  strategy(own(value, "strategy"));
  replay(value.input);
  check((value.accepted_quote === null) === (value.reservation === null), "RESERVATION_PAIR");
  if (value.accepted_quote !== null) quote(value.accepted_quote);
}

// A single ordering for all hosts, independent of locale/ICU collation.
function compareId(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
export function selectPaperAdmissionQuote(input, decision) {
  // A quote that has already expired by the decision time can never be
  // admitted (quoteFailure refuses valid_until_ms < decision time), so it
  // must not shadow an earlier quote that is still valid: selection takes
  // the latest available quote that is still live at the decision.
  return input.quote_observations.filter(q =>
    q.available_at_ms <= input.decision_at_ms && q.observed_at_ms <= input.decision_at_ms &&
    !(q.valid_until_ms < input.decision_at_ms) &&
    q.snapshot_id === input.snapshot.snapshot_id && q.side === decision.action &&
    q.stock_raw_units === decision.stock_raw_units
  ).sort((a,b) => b.available_at_ms - a.available_at_ms || compareId(a.quote_id,b.quote_id))[0] ?? null;
}
export function selectPaperFillObservation(input, accepted, latency) {
  return input.quote_observations.filter(q =>
    q.available_at_ms >= input.decision_at_ms + latency &&
    q.observed_at_ms >= input.decision_at_ms + latency && q.side === accepted.side &&
    q.stock_raw_units === accepted.stock_raw_units && q.snapshot_id === input.snapshot.snapshot_id
  ).sort((a,b) => a.available_at_ms - b.available_at_ms || compareId(a.quote_id,b.quote_id))[0] ?? null;
}
