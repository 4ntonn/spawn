import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  discoverBaseBullIndirectSettlement, discoverBaseBullSettlement,
  type BaseBullFundingTerms, type BullBaseRpc,
} from "../src/external-work/bull-base-funding";

interface Sample {
  terms: BaseBullFundingTerms; kind: "release" | "refund"; deferred: boolean;
  checkpoint: { block_number: number; block_hash: string };
  funding_tx: string; terminal_tx: string; calls: [string, unknown[], unknown][];
}
const samples: Sample[] = JSON.parse(readFileSync(
  new URL("./fixtures/bull-permissionless-anvil.json", import.meta.url), "utf8",
));
const router = "0x" + "ab".repeat(20);
const implementation = "0x" + "cd".repeat(20);
const proxyCode = "0x" + "ef".repeat(20);
const substituted = "0x" + "99".repeat(32);
function directRpc(s: Sample): BullBaseRpc {
  return async (method, params) => {
    const found = s.calls.find(([m,p]) => m === method && JSON.stringify(p) === JSON.stringify(params));
    if (!found) throw Error("Unrecorded RPC " + method);
    return structuredClone(found[2]);
  };
}
/** Transform the existing direct Anvil receipts into SYNTHETIC indirect
 * RPC envelopes/traces. No actual indirect execution is claimed. */
function fixture(s: Sample, proxy = false) {
  const read = directRpc(s);
  const original = s.calls.find(([m,p]) => m === "eth_getTransactionByHash" && p[0] === s.terminal_tx)![2] as any;
  const receipt = s.calls.find(([m,p]) => m === "eth_getTransactionReceipt" && p[0] === s.terminal_tx)![2] as any;
  const outerInput = "0x12345678";
  const log = (l: any, pos: number) => ({
    address: l.address, topics: l.topics, data: l.data, position: "0x" + pos.toString(16),
  });
  const token: any = {
    type: "CALL", from: s.terms.contract, to: s.terms.token, input: "0xa9059cbb", value: "0x0",
    ...(s.deferred ? { error: "execution reverted" } : {
      calls: [{ type: "DELEGATECALL", from: s.terms.token, to: implementation,
        input: "0xa9059cbb", value: "0x0",
        logs: receipt.logs.filter((l: any) => l.address === s.terms.token).map((l: any) => log(l, 0)) }],
    }),
  };
  const settlement: any = {
    type: "CALL", from: router, to: s.terms.contract, input: original.input, value: "0x0",
    calls: [token], logs: receipt.logs.filter((l: any) => l.address === s.terms.contract).map((l: any) => log(l, 1)),
  };
  const trace: any = {
    type: "CALL", from: original.from, to: router, input: outerInput, value: "0x0",
    calls: proxy ? [{ type: "DELEGATECALL", from: router, to: proxyCode,
      input: outerInput, value: "0x0", calls: [settlement] }] : [settlement],
  };
  const rpc: BullBaseRpc = async (m,p) => {
    const value = await read(m,p);
    if (p[0] === s.terminal_tx && (m === "eth_getTransactionReceipt" || m === "eth_getTransactionByHash")) {
      const v = value as any; v.to = router;
      if (m === "eth_getTransactionByHash") v.input = outerInput;
    }
    return value;
  };
  const traceRpc: BullBaseRpc = async (m,p) => {
    if (m === "debug_traceTransaction") {
      expect(p).toEqual([s.terminal_tx, { tracer: "callTracer", timeout: "5s",
        tracerConfig: { onlyTopCall: false, withLog: true } }]);
      return structuredClone(trace);
    }
    return rpc(m,p);
  };
  return { rpc, traceRpc, trace, settlement, token, receipt };
}

describe("Base indirect settlement read-only provenance", () => {
  it.each(samples)("replays $kind deferred=$deferred through a router and proxy", async s => {
    for (const proxy of [false,true]) {
      const f = fixture(s, proxy);
      const original = await discoverBaseBullSettlement(s.terms, s.funding_tx, directRpc(s), s.checkpoint);
      const observed = await discoverBaseBullIndirectSettlement(s.terms, s.funding_tx, f.rpc, f.traceRpc, s.checkpoint);
      expect(observed).toMatchObject({
        lock: original?.lock, observed: original?.observed, priorReview: original?.priorReview,
        caller: router, observation_only: true, credit_claim_qualified: false, authorized_to_spend: false,
        trace_provenance: { transaction_hash: s.terminal_tx, block_hash: f.receipt.blockHash,
          outer_target: router, internal_caller: router, call_path: proxy ? [0,0] : [0],
          trace_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
      });
      const reopened = fixture(s, proxy);
      expect(await discoverBaseBullIndirectSettlement(s.terms, s.funding_tx, reopened.rpc, reopened.traceRpc, s.checkpoint)).toEqual(observed);
      await expect(discoverBaseBullSettlement(s.terms, s.funding_tx, f.rpc, s.checkpoint)).rejects.toThrow();
    }
  });
  it("does not upgrade missing or reorged review chronology", async () => {
    const s = samples[0], f = fixture(s);
    for (const cp of [null, { ...s.checkpoint, block_hash: substituted }]) {
      expect((await discoverBaseBullIndirectSettlement(s.terms, s.funding_tx, f.rpc, f.traceRpc, cp))?.priorReview).toBe(false);
    }
  });
  it("returns no indirect observation for a direct receipt", async () => {
    const s = samples[0], rpc = directRpc(s);
    expect(await discoverBaseBullIndirectSettlement(s.terms,s.funding_tx,rpc,async(m,p)=>rpc(m,p),s.checkpoint)).toBeNull();
  });
  it.each(["missing", "outage", "unfinalized", "orphan"] as const)("holds %s trace evidence", async fault => {
    const s = samples[0], f = fixture(s);
    const traceRpc: BullBaseRpc = async(m,p) => {
      if (m === "debug_traceTransaction") {
        if (fault === "missing") return null;
        if (fault === "outage") throw Error("archive unavailable");
      }
      const v = await f.traceRpc(m,p) as any;
      if (fault === "unfinalized" && m === "eth_getBlockByNumber" && p[0] === "finalized") v.number = "0x1";
      if (fault === "orphan" && m === "eth_getBlockByNumber" && p[0] === f.receipt.blockNumber) v.hash = substituted;
      return v;
    };
    const result = discoverBaseBullIndirectSettlement(s.terms,s.funding_tx,f.rpc,traceRpc,s.checkpoint);
    if (fault === "outage") await expect(result).rejects.toMatchObject({code:"BULL_BASE_TRACE_UNAVAILABLE",retryable:true});
    else expect(await result).toBeNull();
  });
  it.each(["root sender", "root input", "root target", "delegate settlement", "wrong calldata",
    "wrong value", "reverted target", "reverted ancestor", "duplicate target", "wrong caller",
    "missing position", "missing logs", "changed log", "reordered logs", "payment outside target",
    "fake log emitter", "depth", "unsupported call", "reverted payment log"] as const)("rejects %s", async fault => {
    const s = samples[0], f = fixture(s,true);
    const {trace,settlement,token} = f;
    const pay = token.calls[0].logs[0];
    if (fault === "root sender") trace.from = router;
    if (fault === "root input") trace.input = "0x";
    if (fault === "root target") trace.to = implementation;
    if (fault === "delegate settlement") settlement.type = "DELEGATECALL";
    if (fault === "wrong calldata") settlement.input = "0x278ecde1" + settlement.input.slice(10);
    if (fault === "wrong value") settlement.value = "0x1";
    if (fault === "reverted target") settlement.error = "execution reverted";
    if (fault === "reverted ancestor") trace.calls[0].error = "execution reverted";
    if (fault === "duplicate target") trace.calls[0].calls.push(structuredClone(settlement));
    if (fault === "wrong caller") settlement.from = implementation;
    if (fault === "missing position") delete settlement.logs[0].position;
    if (fault === "missing logs") settlement.logs = [];
    if (fault === "changed log") settlement.logs[0].data = substituted;
    if (fault === "reordered logs") settlement.logs[0].position = "0x0";
    if (fault === "payment outside target") { token.calls[0].logs = []; trace.calls.unshift({
      type:"CALL",from:router,to:s.terms.token,input:"0x",value:"0x0",logs:[pay],
    }); }
    if (fault === "fake log emitter") pay.address = implementation;
    if (fault === "depth") {
      let last = token.calls[0]; for(let i=0;i<30;i++) {
        const n = {type:"DELEGATECALL",from:s.terms.token,to:implementation,input:"0x",value:"0x0",calls:[]};
        last.calls=[n];last=n;
      }
    }
    if (fault === "unsupported call") token.type = "CALLCODE";
    if (fault === "reverted payment log") token.error = "execution reverted";
    await expect(discoverBaseBullIndirectSettlement(s.terms,s.funding_tx,f.rpc,f.traceRpc,s.checkpoint)).rejects.toMatchObject({code:"BULL_BASE_TRACE_EVIDENCE_MISMATCH"});
  });
  it.each(["wrong chain", "changed receipt", "receipt position", "changed block after trace"] as const)("rejects independent %s", async fault => {
    const s = samples[0], f = fixture(s);
    let traced = false;
    const traceRpc: BullBaseRpc = async(m,p)=>{
      const v=await f.traceRpc(m,p) as any;
      if(m==="debug_traceTransaction") traced=true;
      if(fault==="wrong chain" && m==="eth_chainId") return "0x1";
      if(fault==="changed receipt" && m==="eth_getTransactionReceipt") v.logs[0].data=substituted;
      if(fault==="receipt position" && m==="eth_getTransactionReceipt") v.transactionIndex="0x1";
      if(fault==="changed block after trace" && traced && m==="eth_getBlockByNumber" && p[0]===f.receipt.blockNumber) {
        v.transactions=[substituted];
      }
      return v;
    };
    await expect(discoverBaseBullIndirectSettlement(s.terms,s.funding_tx,f.rpc,traceRpc,s.checkpoint)).rejects.toThrow();
  });
  it("refuses the same RPC port", async()=>{
    const s=samples[0], f=fixture(s);
    await expect(discoverBaseBullIndirectSettlement(s.terms,s.funding_tx,f.rpc,f.rpc,s.checkpoint)).rejects.toThrow();
  });
});
