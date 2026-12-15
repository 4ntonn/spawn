import { Interface,keccak256 } from "ethers";
import { readFileSync } from "node:fs";
import {baseBullV5LayoutEvidence,baseBullV5PoolLayoutAuthority,BULL_BASE_V5_LAYOUT_REF} from "../src/external-work/bull-base-v5-layout";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { describe,expect,it,vi } from "vitest";
import { hash } from "../src/common";
import { baseValidityDigest,baseValidityTypedData,verifyBaseValidityAuthorization,prepareBaseBullValidityCandidate,
  baseBullOwedSlot,observeBaseBullPoolGuard,type BaseValidityPredicate,type BaseBullPoolLayoutProof } from "../src/external-work/bull-base-validity";
import type { BullBuyerWalletRequest } from "../src/external-work/bull-base-buyer-wallet";
import type { BullBaseCreditRequest } from "../src/external-work/bull-base-credit-wallet";
import type { BullOrder } from "../src/external-work/bull-funded-order";
import { terms } from "./bull-base-signed-fixtures";
import { deferredPayment } from "./bull-credit-rpc";
const addr=(b:string)=>"0x"+b.repeat(40), txHash="0x"+"44".repeat(32);
const payer=new Wallet("0x"+"42".repeat(32)),other=new Wallet("0x"+"63".repeat(32));
const nonce=9007199254740000;
const window={firstBlock:64_411_010,lastBlock:64_411_016};
const q=(n:bigint|number)=>"0x"+n.toString(16);
const word=(n:bigint|string)=>"0x"+BigInt(n).toString(16).padStart(64,"0");
const allMask="0x"+"ff".repeat(32);
async function buyerFixture(step:"approve"|"fund"="approve"){
  const tx=Transaction.from({type:2,chainId:8453,nonce,to:step==="approve"?terms.token:terms.contract,
    value:step==="approve"?0:3000,data:"0x",gasLimit:50000,maxFeePerGas:5,maxPriorityFeePerGas:1,accessList:[]});
  const raw=await payer.signTransaction(tx),signed=Transaction.from(raw);
  const body={order_id:terms.order_id,order_digest:hash(terms),step,sender:terms.payer,unsigned_transaction:tx.unsignedSerialized,
    quote_expiry_seconds:terms.expires_at_seconds,additional_fee_bound_wei:"2000",max_gas_cost_wei:terms.max_gas_cost_wei};
  const request:BullBuyerWalletRequest={...body,request_id:hash(body)};
  return {entry:{request,transaction_hash:signed.hash},raw,tx};
}

describe("Base v1.5.0 validity authorization",()=>{
  it("reproduces both upstream independently encoded EIP-712 vectors",()=>{
    // base/base e0fe7fa, validity_authorization.rs upstream tests.
    const predicates:BaseValidityPredicate[]=[
      {type:"balance",params:{address:addr("2"),op:">",value:"0xa"}},
      {type:"storage",params:{address:addr("3"),slot:"0x7",mask:"0xff",op:"=",value:"0x1"}},
      {type:"block_number",params:{op:"<=",value:"0x64"}},
      {type:"flashblock_index",params:{op:"<=",value:"0x3"}},
    ];
    expect(baseValidityDigest(txHash,predicates)).toBe("0xccc8fc76b39e370a65b7e6c377ad2f7a00d309b80f5e100cf119b03f41de294d");
    expect(baseValidityDigest(txHash,[{type:"nonce",params:{address:addr("4"),op:"=",value:"0x7"}}]))
      .toBe("0x021385c3ddaed95323b4f834b255046fb76b8a315ea935efaec986ae00d2ffec");
  });
  it("canonicalizes predicate order, default mask and duplicates without changing semantics",()=>{
    const a:BaseValidityPredicate={type:"storage",params:{address:addr("3"),slot:"0x7",op:"=",value:"0x1"}};
    const b:BaseValidityPredicate={type:"block_number",params:{op:"<=",value:"0x64"}};
    expect(baseValidityDigest(txHash,[a,b])).toBe(baseValidityDigest(txHash,[b,{...a,params:{...a.params,mask:allMask}}]));
    expect(baseValidityDigest(txHash,[a,b,a])).not.toBe(baseValidityDigest(txHash,[a,b]));
    expect(()=>baseValidityDigest(txHash,[{...a,params:{...a.params,mask:"0x0"}}])).toThrow();
    expect(()=>baseValidityDigest(txHash,Array(65).fill(a))).toThrow();
  });
  it("verifies exact sender signature and rejects removed, replaced or repriced predicates",async()=>{
    const f=await buyerFixture(),plan=prepareBaseBullValidityCandidate(f.entry,f.raw,window);
    const data=baseValidityTypedData(plan.transaction_hash,plan.predicates);
    const sig=await payer.signTypedData(data.domain,data.types,data.value);
    expect(verifyBaseValidityAuthorization(plan.transaction_hash,plan.sender,plan.predicates,sig)).toMatchObject({r:expect.any(String),s:expect.any(String),yParity:expect.any(String)});
    expect(()=>verifyBaseValidityAuthorization(plan.transaction_hash,plan.sender,[...plan.predicates].reverse(),sig)).not.toThrow();
    const bad=[...plan.predicates.slice(0,-1),{type:"balance",params:{address:plan.sender,op:"<=",value:"0xffff"}}] as BaseValidityPredicate[];
    for(const predicates of [plan.predicates.slice(1),bad,[...plan.predicates,plan.predicates[0]]])
      expect(()=>verifyBaseValidityAuthorization(plan.transaction_hash,plan.sender,predicates,sig)).toThrow("BULL_BASE_VALIDITY_SIGNATURE_REQUIRED");
    const wrong=await other.signTypedData(data.domain,data.types,data.value);
    expect(()=>verifyBaseValidityAuthorization(plan.transaction_hash,plan.sender,plan.predicates,wrong)).toThrow("BULL_BASE_VALIDITY_SIGNATURE_REQUIRED");
    expect(()=>verifyBaseValidityAuthorization(txHash,plan.sender,plan.predicates,sig)).toThrow("BULL_BASE_VALIDITY_SIGNATURE_REQUIRED");
  });
  it.each(["approve","fund"] as const)("builds the original %s balance/nonce/block guard and separates payable value",async step=>{
    const f=await buyerFixture(step),plan=prepareBaseBullValidityCandidate(f.entry,f.raw,window);
    expect(plan).toMatchObject({request_id:f.entry.request.request_id,nonce,execution_fee_bound_wei:"250000",
      additional_fee_bound_wei:"2000",protocol_value_wei:step==="approve"?"0":"3000",
      candidate_balance_ceiling_wei:step==="approve"?"252000":"255000",submission_authorized:false,
      admission:"held_pending_inclusion_and_transport_qualification"});
    expect(plan.predicates).toContainEqual({type:"balance",params:{address:terms.payer,op:"<=",value:q(252000n+f.tx.value)}});
    expect(plan.predicates).toContainEqual({type:"nonce",params:{address:terms.payer,op:"=",value:q(nonce)}});
    expect(plan.predicates).toContainEqual({type:"block_number",params:{op:"<=",value:q(window.lastBlock)}});
    expect(JSON.stringify(plan)).not.toContain(f.raw);
    const {candidate_digest,...body}=plan;expect(candidate_digest).toBe(hash(body));
    // Given the stated precharge rule, every accepted extra fee is <= 2000.
    const max=BigInt(plan.candidate_balance_ceiling_wei);
    for(const extra of [0n,1999n,2000n,2001n,3000n]){
      const required=250000n+f.tx.value+extra;
      expect(required<=max).toBe(extra<=2000n);
    }
  });
  it("refuses absent or altered original, changed signed nonce, or unbounded block window",async()=>{
    const f=await buyerFixture();
    const wrong=await payer.signTransaction({...f.tx.toJSON(),nonce:nonce+1});
    expect(()=>prepareBaseBullValidityCandidate(f.entry,wrong,window)).toThrow();
    expect(()=>prepareBaseBullValidityCandidate({...f.entry,transaction_hash:null},f.raw,window)).toThrow();
    expect(()=>prepareBaseBullValidityCandidate({...f.entry,request:{...f.entry.request,additional_fee_bound_wei:"0"}},f.raw,window)).toThrow();
    expect(()=>prepareBaseBullValidityCandidate(f.entry,f.raw,{...window,lastBlock:window.firstBlock+9})).toThrow();
    expect(()=>prepareBaseBullValidityCandidate(f.entry,f.raw,{...window,lastBlock:window.firstBlock-1})).toThrow();
    // Hex-shaped but undecodable signed bytes (a damaged journal row) are a
    // typed mismatch, not a raw ethers decode error.
    for(const malformed of ["0x02c0","0x02ff"])
      expect(()=>prepareBaseBullValidityCandidate(f.entry,malformed,window))
        .toThrow("BULL_BASE_VALIDITY_MISMATCH");
  });
});

async function creditFixture(){
  const funding="0x"+"aa".repeat(32),settlement="0x"+"bb".repeat(32);
  const order:BullOrder={terms,order_digest:hash(terms),
    approvals:{buyer:{role:"buyer",owner_id:"buyer-owner",installation_id:terms.buyer_installation,wallet:terms.payer,order_digest:hash(terms),receipt_id:"buyer-approval"},
      seller:{role:"seller",owner_id:"seller-owner",installation_id:terms.seller_installation,wallet:terms.payee,order_digest:hash(terms),receipt_id:"seller-approval"}},
    status:"settlement_intent",job_id:null,funding_tx:funding,lock:{transaction_hash:funding,block_hash:"0x"+"ab".repeat(32),block_number:64410960,agreement_id:"21"},
    delivery:null,review:null,settlement_intent:{kind:"refund",transaction_hash:settlement,review_receipt_id:null},
    terminal:null,deferred_credit:null,settlement_check:"credit_unclaimed"};
  const blockOffset=64410952;
  const f=deferredPayment(order,"refund",terms.payer,blockOffset);
  f.history.length=0;
  order.deferred_credit={type:"credit",receipt:{agreement_id:"21",transaction_hash:settlement,block_hash:"0x"+"b".repeat(64),
    block_number:blockOffset+0x20,kind:"refund",recipient:terms.payer,amount_micro:terms.amount_micro,token:terms.token,contract:terms.contract},transaction_index:0};
  const tx=Transaction.from({type:2,chainId:8453,nonce,to:terms.contract,value:0,gasLimit:50000,maxFeePerGas:5,maxPriorityFeePerGas:1,
    accessList:[],data:new Interface(["function claim(address)"]).encodeFunctionData("claim",[terms.token])});
  const raw=await payer.signTransaction(tx);
  const body={schema:"spawn.bull-base-credit-wallet-request.v1" as const,order_id:terms.order_id,order_digest:hash(terms),
    agreement_id:"21",funding_transaction_hash:funding,settlement_transaction_hash:settlement,credit_digest:hash(order.deferred_credit),
    sender:terms.payer,destination:terms.payer,token:terms.token,amount_micro:terms.amount_micro,unsigned_transaction:tx.unsignedSerialized,
    additional_fee_bound_wei:"2000",prior_gas_bound_wei:"100000",claim_gas_bound_wei:"252000",aggregate_gas_bound_wei:"352000",
    max_gas_cost_wei:terms.max_gas_cost_wei};
  const request:BullBaseCreditRequest={...body,request_id:hash(body)};
  const code="0x60006000",layout:BaseBullPoolLayoutProof={contract:terms.contract,runtimeCodeHash:keccak256(code),
    owedMappingRoot:"0x7",layoutRef:hash("fixture layout, not deployed source"),assetThenBeneficiary:true,onlyBeneficiaryCanDecrease:true,immutableCode:true};
  const slot=baseBullOwedSlot(terms.token,terms.payer,layout.owedMappingRoot);
  const at={blockHash:"0x"+"d".repeat(64),requireCanonical:true};
  const rpc=async(method:string,args:readonly unknown[])=>{
    if(method==="eth_getCode"){expect(args[1]).toEqual(at);return args[0]===terms.contract?code:"0x";}
    if(method==="eth_getStorageAt"){expect(args).toEqual([terms.contract,slot,at]);return word(terms.amount_micro);}
    if(method==="eth_getTransactionCount"){expect(args).toEqual([terms.payer,at]);return q(nonce);}
    if(method==="eth_call"&&((args[0] as {data:string}).data===new Interface(["function owed(address,address) view returns(uint256)"]).encodeFunctionData("owed",[terms.token,terms.payer]))){
      expect(args[1]).toEqual(at);return word(terms.amount_micro);
    }
    return f.rpc(method,args);
  };
  return {order,request,entry:{request,transaction_hash:Transaction.from(raw).hash},raw,layout,slot,rpc,f};
}

describe("pooled-credit conditional candidate",()=>{
  it("requires existing exact first-credit history, immutable layout proof, getter/slot, and matching beneficiary nonce",async()=>{
    const f=await creditFixture();
    const observation=await observeBaseBullPoolGuard(f.order,f.request,{verify:()=>f.layout},f.rpc);
    expect(observation).toMatchObject({storage_slot:f.slot,beneficiary_nonce:nonce,amount_micro:terms.amount_micro,
      finalized_block_number:64410952+0x25,layout_ref:f.layout.layoutRef});
    const plan=prepareBaseBullValidityCandidate(f.entry,f.raw,window,observation!);
    expect(plan.pool_evidence_digest).toBe(hash(observation));
    expect(plan.predicates).toContainEqual({type:"storage",params:{address:terms.contract,slot:q(BigInt(f.slot)),mask:allMask,
      op:"=",value:q(BigInt(terms.amount_micro))}});
    expect(plan.submission_authorized).toBe(false);
    expect(()=>prepareBaseBullValidityCandidate(f.entry,f.raw,window)).toThrow("BULL_BASE_POOL_GUARD_REQUIRED");
    expect(()=>prepareBaseBullValidityCandidate(f.entry,f.raw,window,{...observation!,beneficiary_nonce:nonce+1}))
      .toThrow("BULL_BASE_POOL_GUARD_MISMATCH");
  });
  it("holds missing layout, already claimed original, code changes, delegated sender, stale nonce, and different storage balance",async()=>{
    const f=await creditFixture();
    await expect(observeBaseBullPoolGuard(f.order,f.request,{verify:()=>null},f.rpc)).rejects.toThrow("BULL_BASE_POOL_LAYOUT_REQUIRED");
    for(const method of ["eth_getCode","eth_getTransactionCount","eth_getStorageAt","eth_call"]){
      const bad=async(m:string,args:readonly unknown[])=>{
        if(m===method&&m==="eth_getCode"&&args[0]===terms.payer)return "0xef0100"+"ab".repeat(20);
        if(m===method&&m==="eth_getTransactionCount")return q(nonce+1);
        if(m===method&&m==="eth_getStorageAt")return word(1n);
        if(m===method&&m==="eth_call"&&(args[0] as {data:string}).data.startsWith(new Interface(["function owed(address,address) view returns(uint256)"]).getFunction("owed")!.selector))return word(1n);
        return f.rpc(m,args);
      };
      await expect(observeBaseBullPoolGuard(f.order,f.request,{verify:()=>f.layout},bad)).rejects.toThrow();
    }
    f.f.history.push(f.f.claimed);
    await expect(observeBaseBullPoolGuard(f.order,f.request,{verify:()=>f.layout},f.rpc)).resolves.toBeNull();
  });

  it("maps malformed predicates, owed-slot inputs, throwing layout authority, and malformed RPC quantities/pools to DomainError",async()=>{
    expect(()=>baseValidityTypedData("not-bytes32",[{type:"block_number",params:{op:">=",value:"0x1"}}])).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_MISMATCH",status:409}),
    );
    expect(()=>baseValidityTypedData("0x"+"11".repeat(32),[{type:"block_number",params:{op:">=",value:"not-hex"}} as unknown as BaseValidityPredicate])).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_MISMATCH",status:409}),
    );
    expect(()=>baseBullOwedSlot("not-an-address",terms.payer,"0x7")).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_MISMATCH",status:409}),
    );
    expect(()=>baseBullOwedSlot(terms.token,terms.payer,"not-a-quantity")).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_MISMATCH",status:409}),
    );
    const f=await creditFixture();
    await expect(
      observeBaseBullPoolGuard(f.order,f.request,{verify:()=>{throw new Error("layout store unavailable");}},f.rpc),
    ).rejects.toMatchObject({code:"BULL_BASE_POOL_LAYOUT_REQUIRED",status:409});
    const badNonceRpc=async(m:string,args:readonly unknown[])=>
      m==="eth_getTransactionCount"?"not-a-quantity":f.rpc(m,args);
    await expect(
      observeBaseBullPoolGuard(f.order,f.request,{verify:()=>f.layout},badNonceRpc),
    ).rejects.toMatchObject({code:"BULL_BASE_POOL_GUARD_MISMATCH",status:409});
    expect(()=>prepareBaseBullValidityCandidate(f.entry,f.raw,window,{...f.order} as unknown as Parameters<typeof prepareBaseBullValidityCandidate>[3])).toThrow(
      expect.objectContaining({code:"BULL_BASE_POOL_GUARD_MISMATCH",status:409}),
    );
  });
});

describe("retained Base v5 compiler layout and exact runtime match",()=>{
  it("reconstructs the deployed bytecode from the compiler output and documented substitutions",async()=>{
    const fixture=JSON.parse(readFileSync(new URL("./fixtures/bull-v5-base-layout-sourcify.json",import.meta.url),"utf8"));
    const e=baseBullV5LayoutEvidence();
    expect(fixture.evidence).toEqual(e);
    expect(hash(e)).toBe(BULL_BASE_V5_LAYOUT_REF);
    expect(fixture.storage).toMatchObject({slot:"7",offset:0,label:"owed",contract:"BullAgreement.sol:BullAgreement"});
    expect(fixture.outerType).toMatchObject({key:"t_address",encoding:"mapping",value:"t_mapping(t_address,t_uint256)"});
    expect(fixture.innerType).toMatchObject({key:"t_address",value:"t_uint256",encoding:"mapping"});
    expect(keccak256(fixture.onchainBytecode)).toBe(e.runtimeCodeHash);
    expect(keccak256(fixture.recompiledBytecode)).toBe(e.recompiledCodeHash);
    expect((fixture.onchainBytecode.length-2)/2).toBe(e.runtimeBytes);
    let restored=fixture.recompiledBytecode.slice(2),previousEnd=0;
    for(const t of fixture.transformations){
      const start=t.offset*2,value=t.value.slice(2),end=start+value.length;
      expect(start).toBeGreaterThanOrEqual(previousEnd);expect(end).toBeLessThanOrEqual(restored.length);
      if(t.reason==="immutable"){
        expect(fixture.immutableReferences[t.id]).toContainEqual({start:t.offset,length:value.length/2});
      }else{
        expect(t.reason).toBe("cborAuxdata");expect(fixture.cborAuxdata[t.id].offset).toBe(t.offset);
        expect(restored.slice(start,end)).toBe(fixture.cborAuxdata[t.id].value.slice(2).toLowerCase());
      }
      restored=restored.slice(0,start)+value+restored.slice(end);previousEnd=end;
    }
    expect("0x"+restored).toBe(fixture.onchainBytecode);
  });
  it("uses the pinned deployment and slot 7 through the actual existing pool verifier",async()=>{
    const f=await creditFixture();
    const profile=baseBullV5PoolLayoutAuthority();
    const fixture=JSON.parse(readFileSync(new URL("./fixtures/bull-v5-base-layout-sourcify.json",import.meta.url),"utf8"));
    const expected=profile.verify(f.order,f.request);
    expect(expected).toMatchObject({contract:terms.contract,owedMappingRoot:"0x7",layoutRef:BULL_BASE_V5_LAYOUT_REF,
      runtimeCodeHash:baseBullV5LayoutEvidence().runtimeCodeHash});
    // Read-only synthetic RPC with exact retained deployed runtime bytes.
    const pinnedRpc=async(method:string,args:readonly unknown[])=>{
      if(method==="eth_getCode"&&args[0]===terms.contract)return fixture.onchainBytecode;
      return f.rpc(method,args);
    };
    const observed=await observeBaseBullPoolGuard(f.order,f.request,profile,pinnedRpc);
    expect(observed).toMatchObject({runtime_code_hash:expected!.runtimeCodeHash,storage_slot:f.slot,layout_ref:BULL_BASE_V5_LAYOUT_REF});
    expect(prepareBaseBullValidityCandidate(f.entry,f.raw,window,observed!).submission_authorized).toBe(false);
    await expect(observeBaseBullPoolGuard(f.order,f.request,profile,f.rpc)).rejects.toThrow("BULL_BASE_POOL_GUARD_MISMATCH");
    expect(profile.verify({...f.order,terms:{...f.order.terms,chain_id:1}} as unknown as BullOrder,f.request)).toBeNull();
    expect(profile.verify(f.order,{...f.request,amount_micro:"1"})).toBeNull();
  });
});
