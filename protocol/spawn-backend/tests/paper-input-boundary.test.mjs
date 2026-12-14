import test from "node:test";
import assert from "node:assert/strict";
import {
  assertPaperData, assertPaperStrategyBoundary, assertPaperPortfolioBoundary,
  assertPaperReplayBoundary, assertPaperQuoteBoundary, assertPaperSnapshotBoundary,
  assertPaperAttemptBoundary, assertPaperAttemptId, selectPaperAdmissionQuote,
  selectPaperFillObservation,
} from "../src/trading/paper-input-boundary.mjs";
const source = "fixture:spyx-v1";
const strategy = () => ({definition:{mode:"paper",accounting_version:"risk-accounting.v2",data_budget:{source_id:source,endpoint:"local/replay"}}});
const quote = (id, available = 100, observed = available) => ({quote_id:id,source_id:source,evidence_mode:"fixture",snapshot_id:"s",side:"buy",stock_raw_units:"5",available_at_ms:available,observed_at_ms:observed,valid_until_ms:available+10000});
const input = () => ({decision_at_ms:100,snapshot:{snapshot_id:"s",source_id:source,evidence_mode:"fixture",endpoint:"local/replay",mark:{source_id:source}},quote_observations:[quote("a"),quote("fill",600)]});
const portfolio = () => ({mode:"paper",version:"spawn.paper-trading.v1",accounting_version:"risk-accounting.v2",strategy:strategy(),last_mark:null,reservations:{}});
const attempt = () => ({attempt_id:"attempt_1",mode:"paper",source:"fixture",strategy:strategy(),input:input(),accepted_quote:quote("a"),reservation:{attempt_id:"attempt_1"}});
const decision = {action:"buy",stock_raw_units:"5"};
const fails = (fn, code) => assert.throws(fn,new RegExp("PAPER_OFFLINE_"+code));
test("plain paper data and shared acyclic references accepted",()=>{
  const p=portfolio();p.shared=p.strategy;
  assertPaperPortfolioBoundary(p);assertPaperStrategyBoundary(p.strategy);
  assertPaperReplayBoundary(input());assertPaperQuoteBoundary(quote("a"));assertPaperAttemptBoundary(attempt());
});
test("live mode and provider substitution cannot be laundered by caller typing",()=>{
  const p=portfolio();p.mode="live";fails(()=>assertPaperPortfolioBoundary(p),"PORTFOLIO");
  const s=strategy();s.definition.mode="live";fails(()=>assertPaperStrategyBoundary(s),"STRATEGY");
  const t=strategy();t.definition.data_budget.endpoint="https://example.invalid";fails(()=>assertPaperStrategyBoundary(t),"STRATEGY");
});
test("snapshot, mark and quote evidence must be fixture-only",()=>{
  for (const mutate of [v=>v.snapshot.evidence_mode="live",v=>v.snapshot.endpoint="network",v=>v.snapshot.mark.source_id="live-mark",v=>v.quote_observations[0].evidence_mode="live",v=>v.quote_observations[1].source_id="live-quote"]) {
    const v=input();mutate(v);fails(()=>assertPaperReplayBoundary(v),"(?:SNAPSHOT|MARK|QUOTE)");
  }
  const p=portfolio();p.last_mark={source_id:"external"};fails(()=>assertPaperPortfolioBoundary(p),"MARK");
  const s=input().snapshot;s.source_id="external";fails(()=>assertPaperSnapshotBoundary(s),"SNAPSHOT");
});
test("retained attempts reject live provenance and partial reservation pair",()=>{
  const a=attempt();a.source="live";fails(()=>assertPaperAttemptBoundary(a),"ATTEMPT");
  const b=attempt();b.accepted_quote.evidence_mode="live";fails(()=>assertPaperAttemptBoundary(b),"QUOTE");
  const c=attempt();c.reservation=null;fails(()=>assertPaperAttemptBoundary(c),"RESERVATION_PAIR");
  const d=attempt();d.accepted_quote=null;d.reservation=null;assertPaperAttemptBoundary(d);
});
test("authority objects, callbacks and getters rejected without invoking them",()=>{
  let invoked=0;
  const p=portfolio();Object.defineProperty(p,"signer",{enumerable:true,get(){invoked++;return {}}});
  fails(()=>assertPaperPortfolioBoundary(p),"DATA_ONLY");assert.equal(invoked,0);
  fails(()=>assertPaperData({callback:()=>{invoked++}}),"DATA_ONLY");
  fails(()=>assertPaperData({toJSON(){invoked++;return {}}}),"DATA_ONLY");
  fails(()=>assertPaperData(new Date()),"DATA_ONLY");assert.equal(invoked,0);
});
test("dictionary pollution, cyclic data and sparse arrays fail closed",()=>{
  fails(()=>assertPaperData(JSON.parse('{"__proto__":{"mode":"live"}}')),"DATA_ONLY");
  for(const id of ["__proto__","constructor","prototype","","x\n","x y"])fails(()=>assertPaperAttemptId(id),"ATTEMPT_ID");
  assertPaperAttemptId("paper_attempt_123");
  const cycle={};cycle.self=cycle;fails(()=>assertPaperData(cycle),"DATA_ONLY");
  fails(()=>assertPaperData(Array(3)),"DATA_ONLY");
});
test("data traversal and quote lists bounded",()=>{
  let nested={};for(let i=0;i<34;i++)nested={nested};fails(()=>assertPaperData(nested),"DATA_LIMIT");
  fails(()=>assertPaperData(Array(100001).fill(null)),"DATA_LIMIT");
  const v=input();v.quote_observations=Array.from({length:17},(_,i)=>quote(String(i)));fails(()=>assertPaperReplayBoundary(v),"REPLAY");
});
test("a single oversized string or key cannot defeat the data limit",()=>{
  assertPaperData({note:"x".repeat(4096)});
  fails(()=>assertPaperData({note:"x".repeat(4097)}),"DATA_LIMIT");
  fails(()=>assertPaperData("x".repeat(4097)),"DATA_LIMIT");
  fails(()=>assertPaperData({["k".repeat(4097)]:1}),"DATA_ONLY");
});
test("pre-decision quote ignores future observation and wrong scope",()=>{
  const v=input();v.quote_observations.push(quote("future",101),quote("late-observed",100,101),{...quote("wrong-size"),stock_raw_units:"6"});
  assert.equal(selectPaperAdmissionQuote(v,decision).quote_id,"a");
  v.quote_observations=v.quote_observations.filter(q=>q.quote_id!=="a");assert.equal(selectPaperAdmissionQuote(v,decision),null);
});
test("an expired latest quote does not shadow an earlier still-valid quote",()=>{
  const v=input();
  v.quote_observations=[{...quote("valid",90),valid_until_ms:10000},{...quote("expired",98),valid_until_ms:99}];
  assert.equal(selectPaperAdmissionQuote(v,decision).quote_id,"valid");
  v.quote_observations=v.quote_observations.filter(q=>q.quote_id!=="valid");
  assert.equal(selectPaperAdmissionQuote(v,decision),null);
  // Expiry is inclusive at the decision time, matching quoteFailure.
  v.quote_observations=[{...quote("edge",100),valid_until_ms:100}];
  assert.equal(selectPaperAdmissionQuote(v,decision).quote_id,"edge");
});
test("fill observation must be observed after latency, not merely available then",()=>{
  const v=input();v.quote_observations=[quote("a"),quote("stale",600,99),quote("fill",700)];
  const q=selectPaperAdmissionQuote(v,decision);
  assert.equal(selectPaperFillObservation(v,q,500).quote_id,"fill");
  v.quote_observations=v.quote_observations.filter(x=>x.quote_id!=="fill");
  assert.equal(selectPaperFillObservation(v,q,500),null);
});
test("tied quotes and first post-latency fill have locale-independent ordering",()=>{
  const v=input();v.quote_observations=[quote("z"),quote("A"),quote("a"),quote("_",600),quote("Z",600),quote("later",700),quote("early",599)];
  const q=selectPaperAdmissionQuote(v,decision);assert.equal(q.quote_id,"A");
  assert.equal(selectPaperFillObservation(v,q,500).quote_id,"Z");
  v.quote_observations.reverse();assert.equal(selectPaperAdmissionQuote(v,decision).quote_id,"A");assert.equal(selectPaperFillObservation(v,q,500).quote_id,"Z");
});


test("quote selection preserves absent expiry and refuses only expired observations",()=>{
  const v = input();
  const missing = {...quote("no-expiry",99)};
  delete missing.valid_until_ms;
  v.quote_observations=[missing];
  const selected = selectPaperAdmissionQuote(v,decision);
  assert.equal(selected.quote_id,"no-expiry");
  const earlier={...quote("valid",90),valid_until_ms:10000};
  const expired={...quote("expired",98),valid_until_ms:99};
  for(const quotes of [[earlier,expired],[expired,earlier]]){
    v.quote_observations=quotes;
    assert.equal(selectPaperAdmissionQuote(v,decision).quote_id,"valid");
  }
  v.quote_observations=[expired];
  assert.equal(selectPaperAdmissionQuote(v,decision),null);
});
