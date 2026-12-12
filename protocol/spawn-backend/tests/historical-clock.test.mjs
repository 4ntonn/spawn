import test from "node:test";
import assert from "node:assert/strict";
import { historicalFactKnownAt, historicalExecutionKnownAt, historicalNativeIdentityAgrees } from "../src/trading/historical-clock.mjs";
const seal = 1000;
const record = (fill = 120, decimals = 9) => ({payload:{kind:"execution",decision_at_ms:fill-20,fill_at_ms:fill,native_asset_id:"fee",native_decimals:decimals},clocks:{event_at_ms:fill,historical_first_available_at_ms:fill,available_at_ms:fill,effective_from_ms:fill,expires_at_ms:900,recorded_at_ms:990,locally_usable_at_ms:999}});
test("current execution fact is known at both its fill and score cut",()=>{
  const r=record();assert(historicalExecutionKnownAt(r,seal,100,150));
  assert(!historicalExecutionKnownAt(r,seal,100,119));
  assert(!historicalExecutionKnownAt(r,seal,101,150));
});
test("a score-time fact cannot substitute for information unavailable at fill",()=>{
  for(const field of ["event_at_ms","historical_first_available_at_ms","available_at_ms","effective_from_ms"]){
    const r=record();r.clocks[field]=125;
    assert(historicalFactKnownAt(r.clocks,seal,150));
    assert(!historicalExecutionKnownAt(r,seal,100,150),field);
  }
});
test("unknown availability, expired fact or unsealed local data fails",()=>{
  for(const [field,value] of [["historical_first_available_at_ms",null],["available_at_ms",null],["expires_at_ms",120],["recorded_at_ms",1001],["locally_usable_at_ms",1001]]){
    const r=record();r.clocks[field]=value;assert(!historicalExecutionKnownAt(r,seal,100,150),field);
  }
});
test("future fee-asset changes cannot retroactively refuse the earlier fill",()=>{
  const now=record(),future=record(300,8);assert(historicalNativeIdentityAgrees([now],now,seal));
  assert(historicalNativeIdentityAgrees([now,future],now,seal));
  assert(!historicalNativeIdentityAgrees([now,future],future,seal));
});
test("an already-known conflicting fee-asset identity refuses current fill",()=>{
  const now=record(),past=record(110,8);assert(!historicalNativeIdentityAgrees([past,now],now,seal));
  const other=record(110);other.payload.native_asset_id="other";assert(!historicalNativeIdentityAgrees([other,now],now,seal));
});
test("future-effective identity and unknown availability do not influence earlier fill",()=>{
  const now=record(),future=record(110,8);future.clocks.effective_from_ms=130;
  assert(historicalNativeIdentityAgrees([now,future],now,seal));
  future.clocks.effective_from_ms=110;future.clocks.historical_first_available_at_ms=null;
  assert(historicalNativeIdentityAgrees([now,future],now,seal));
});
