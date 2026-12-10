// As-of predicates shared by the offline historical evaluator. A sealed dataset
// permits reconstruction; its later contents are not evidence at an earlier cut.
export function historicalFactKnownAt(clock, sealAt, at) {
  return clock.event_at_ms <= at && clock.historical_first_available_at_ms !== null &&
    clock.historical_first_available_at_ms <= at && clock.available_at_ms !== null &&
    clock.available_at_ms <= at && clock.effective_from_ms <= at && clock.expires_at_ms > at &&
    clock.recorded_at_ms <= sealAt && clock.locally_usable_at_ms <= sealAt;
}

export function historicalExecutionKnownAt(record, sealAt, decisionAt, scoreAt) {
  const p = record.payload;
  return p.kind === "execution" && p.decision_at_ms === decisionAt &&
    p.fill_at_ms > decisionAt && p.fill_at_ms <= scoreAt &&
    historicalFactKnownAt(record.clocks, sealAt, p.fill_at_ms) &&
    historicalFactKnownAt(record.clocks, sealAt, scoreAt);
}

export function historicalNativeIdentityAgrees(records, selected, sealAt) {
  const p = selected.payload;
  if (p.kind !== "execution" || !historicalFactKnownAt(selected.clocks, sealAt, p.fill_at_ms)) return false;
  // Only identities available at this fill can constrain it. A future change
  // is checked when it becomes known, not retroactively against earlier fills.
  return records.every(record => record.payload.kind !== "execution" ||
    !historicalFactKnownAt(record.clocks, sealAt, p.fill_at_ms) ||
    (record.payload.native_asset_id === p.native_asset_id && record.payload.native_decimals === p.native_decimals));
}
