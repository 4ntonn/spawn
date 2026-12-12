import { describe, expect, it } from "vitest";
import { keccak256 } from "ethers";
import { observeBullEvmDeployment, type BullDeploymentRpc } from "../src/external-work/bull-evm-deployment-evidence";
import { bullHireChains } from "../src/external-work/bull-hire";

const chains = ["robinhood", "arc", "elysium"] as const;
type Chain = typeof chains[number];
const d = (byte: string) => "0x" + byte.repeat(32);
const genesis = d("11"), canonical = d("22"), later = d("33"), wrong = d("44");
const zero = d("00"), code = "0x60016000", otherCode = "0x60026000";
const implementation = "0x" + "ab".repeat(20), beacon = "0x" + "cd".repeat(20);
const word = (address: string) => "0x" + address.slice(2).padStart(64, "0");
const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const beaconSlot = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const head = (number: string, hash: string) => ({ number, hash, timestamp: number === "0x0" ? "0x1" : "0x64" });
function fixture(chain: Chain, advanced = false) {
  const config = bullHireChains[chain];
  const calls: [string, readonly unknown[]][] = [];
  const rpc: BullDeploymentRpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "eth_chainId") return "0x" + config.id.toString(16);
    if (method === "eth_getBlockByNumber") {
      expect(params[1]).toBe(false);
      if (params[0] === "0x0") return head("0x0", genesis);
      if (params[0] === "finalized") return advanced ? head("0xb", later) : head("0xa", canonical);
      if (params[0] === "0xa") return head("0xa", canonical);
      if (params[0] === "0xb") return head("0xb", later);
      throw Error("unexpected block");
    }
    expect(params.at(-1)).toEqual({ blockHash: canonical, requireCanonical: true });
    if (method === "eth_getCode") {
      expect([config.agreement, config.token, implementation, beacon]).toContain(params[0]);
      return params[0] === implementation || params[0] === beacon ? otherCode : code;
    }
    if (method === "eth_getStorageAt") {
      expect([implementationSlot, beaconSlot]).toContain(params[1]);
      return params[0] === config.token && params[1] === implementationSlot ? word(implementation) : zero;
    }
    if (method === "eth_call") {
      expect(params[0]).toEqual({ to: config.token, data: "0x313ce567" });
      return "0x" + "6".padStart(64, "0");
    }
    throw Error("Unexpected method " + method);
  };
  return { rpc, calls };
}
function replayOf(seen: NonNullable<Awaited<ReturnType<typeof observeBullEvmDeployment>>>) {
  return { genesis_hash: seen.genesis_hash, block_number: seen.block_number,
    block_hash: seen.block_hash, evidence_digest: seen.evidence_digest };
}
describe("non-Base EVM deployment evidence (synthetic RPC)", () => {
  it.each(chains)("pins %s common finalized code and denomination and replays exact retained evidence", async chain => {
    const a = fixture(chain), b = fixture(chain, true);
    const seen = await observeBullEvmDeployment({chain}, a.rpc, b.rpc);
    expect(seen).toMatchObject({
      chain, chain_id: bullHireChains[chain].id, block_number: 10, block_hash: canonical,
      payment_symbol: chain === "robinhood" ? "USDG" : "USDC",
      gas_symbol: chain === "arc" ? "USDC" : chain === "elysium" ? "HYPE" : "ETH",
      advertised_fee_mode: chain === "robinhood" ? "burner" : "treasury",
      payment_decimals: 6, gas_decimals: 18,
      agreement: { address: bullHireChains[chain].agreement, runtime_keccak256: keccak256(code), runtime_bytes: 4,
        implementation: null, beacon: null, effective_execution_code_verified: false },
      payment: { address: bullHireChains[chain].token, implementation: {
        address: implementation, runtime_keccak256: keccak256(otherCode), runtime_bytes: 4 } },
      source_verified: false, finality_policy_qualified: false,
      fee_enforcement_qualified: false, funded_lifecycle_qualified: false, authorized_to_spend: false,
    });
    expect(seen).not.toBeNull();
    const c = fixture(chain,true), e = fixture(chain,true);
    expect(await observeBullEvmDeployment({chain,replay:replayOf(seen!)}, c.rpc, e.rpc)).toEqual(seen);
    expect(a.calls.every(([m]) => ["eth_chainId","eth_getBlockByNumber","eth_getCode","eth_getStorageAt","eth_call"].includes(m))).toBe(true);
  });
  it("records beacon code without certifying effective implementation", async () => {
    const chain = "arc", a = fixture(chain), b = fixture(chain);
    const withBeacon = (rpc: BullDeploymentRpc): BullDeploymentRpc => async(m,p) => {
      if (m === "eth_getStorageAt" && p[0] === bullHireChains[chain].token)
        return p[1] === beaconSlot ? word(beacon) : zero;
      return rpc(m,p);
    };
    expect((await observeBullEvmDeployment({chain},withBeacon(a.rpc),withBeacon(b.rpc)))?.payment).toMatchObject({
      beacon: {address:beacon,runtime_keccak256:keccak256(otherCode)},
      implementation:null,effective_execution_code_verified:false,
    });
  });
  it.each(["chain","genesis","equal-height finality","anchor hash","anchor number","code","implementation","bad slot","both proxy slots","self proxy","decimals","malformed code","oversized code","post-read anchor","post-read genesis","post-read chain"] as const)("refuses %s drift", async fault => {
    const chain = "robinhood", a = fixture(chain), b = fixture(chain);
    let blockReads=0, genesisReads=0, chainReads=0;
    const altered: BullDeploymentRpc = async(m,p) => {
      if (m === "eth_chainId") {
        chainReads++; if (fault === "chain" || (fault === "post-read chain" && chainReads>1)) return "0x1";
      }
      if (m === "eth_getBlockByNumber" && p[0] === "0x0") {
        genesisReads++; if(fault==="genesis" || (fault==="post-read genesis" && genesisReads>1)) return head("0x0",wrong);
      }
      if(m==="eth_getBlockByNumber" && p[0]==="finalized" && fault==="equal-height finality") return head("0xa",wrong);
      if(m==="eth_getBlockByNumber" && p[0]==="0xa") {
        blockReads++; if(fault==="anchor hash" || (fault==="post-read anchor" && blockReads>1)) return head("0xa",wrong);
        if(fault==="anchor number") return head("0x9",canonical);
      }
      if(m==="eth_getCode" && p[0]===bullHireChains[chain].agreement) {
        if(fault==="code") return otherCode;
        if(fault==="malformed code") return "0x123";
        if(fault==="oversized code") return "0x"+"aa".repeat(131073);
      }
      if(m==="eth_getStorageAt" && p[0]===bullHireChains[chain].token) {
        if(fault==="implementation" && p[1]===implementationSlot) return zero;
        if(fault==="bad slot" && p[1]===implementationSlot) return wrong;
        if(fault==="both proxy slots" && p[1]===beaconSlot) return word(beacon);
        if(fault==="self proxy" && p[1]===implementationSlot) return word(bullHireChains[chain].token);
      }
      if(m==="eth_call" && fault==="decimals") return "0x"+"12".padStart(64,"0");
      return b.rpc(m,p);
    };
    await expect(observeBullEvmDeployment({chain},a.rpc,altered)).rejects.toMatchObject({code:"BULL_EVM_DEPLOYMENT_EVIDENCE_MISMATCH"});
  });
  it.each(["eth_getCode","eth_getStorageAt","eth_call","eth_getBlockByNumber"] as const)("holds on %s outage", async method => {
    const chain="elysium", a=fixture(chain), b=fixture(chain);
    await expect(observeBullEvmDeployment({chain},a.rpc,async(m,p)=>{
      if(m===method) throw Error("archive pruned"); return b.rpc(m,p);
    })).rejects.toMatchObject({code:"BULL_EVM_DEPLOYMENT_UNAVAILABLE",retryable:true});
  });
  it("holds missing or native-represented code and pruned block history",async()=>{
    const chain="arc",a=fixture(chain),b=fixture(chain);
    await expect(observeBullEvmDeployment({chain},a.rpc,async(m,p)=>m==="eth_getCode"?"0x":b.rpc(m,p)))
      .rejects.toMatchObject({code:"BULL_EVM_DEPLOYMENT_CODE_UNAVAILABLE",retryable:true});
    await expect(observeBullEvmDeployment({chain},a.rpc,async(m,p)=>m==="eth_getBlockByNumber"&&p[0]==="0xa"?null:b.rpc(m,p)))
      .rejects.toMatchObject({code:"BULL_EVM_DEPLOYMENT_HISTORY_UNAVAILABLE",retryable:true});
  });
  it("does not admit a nonfinalized retained anchor or a finality regression",async()=>{
    const chain="arc", a=fixture(chain),b=fixture(chain);
    const seen=await observeBullEvmDeployment({chain},a.rpc,b.rpc);
    expect(await observeBullEvmDeployment({chain,replay:{...replayOf(seen!),block_number:11}},a.rpc,b.rpc)).toBeNull();
    await expect(
      observeBullEvmDeployment({chain,replay:{...replayOf(seen!),genesis_hash:wrong,block_number:11}},a.rpc,b.rpc),
    ).rejects.toMatchObject({code:"BULL_EVM_DEPLOYMENT_EVIDENCE_MISMATCH"});
    let roots=0;
    expect(await observeBullEvmDeployment({chain},a.rpc,async(m,p)=>{
      if(m==="eth_getBlockByNumber"&&p[0]==="finalized"&&++roots>1) return head("0x9",wrong);
      return b.rpc(m,p);
    })).toBeNull();
  });
  it("rejects changed retained digest and same-port or non-deal input",async()=>{
    const chain="robinhood",a=fixture(chain),b=fixture(chain);
    const seen=await observeBullEvmDeployment({chain},a.rpc,b.rpc);
    await expect(observeBullEvmDeployment({chain,replay:{...replayOf(seen!),evidence_digest:"sha256:"+"a".repeat(64)}},a.rpc,b.rpc)).rejects.toThrow();
    await expect(observeBullEvmDeployment({chain},a.rpc,a.rpc)).rejects.toThrow();
    for(const invalid of ["base","near","solana"] as const)
      await expect(observeBullEvmDeployment({chain:invalid as Chain},a.rpc,b.rpc)).rejects.toThrow();
  });
});
