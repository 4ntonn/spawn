import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Wallet} from "ethers/wallet";
import {Transaction} from "ethers/transaction";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {hash} from "../src/common";
import {BaseBullValidityJournal,type BaseValidityScope} from "../src/external-work/bull-base-validity-journal";
import {BullFundedOrderStore,type BullFundedTerms} from "../src/external-work/bull-funded-order";
import {BullBaseBuyerWalletJournal} from "../src/external-work/bull-base-buyer-wallet";
import {BullBaseSettlementWalletJournal} from "../src/external-work/bull-base-settlement-wallet";
import {BullBaseCreditWalletJournal} from "../src/external-work/bull-base-credit-wallet";
import {terms,quote} from "./bull-base-signed-fixtures";
import {deferredPayment} from "./bull-credit-rpc";
import {TestSql} from "./sql";
const payer=new Wallet("0x"+"42".repeat(32)),other=new Wallet("0x"+"63".repeat(32));
const gas={nonce:9007199254740000,gas_limit:"400000",max_fee_per_gas_wei:"1",max_priority_fee_per_gas_wei:"0"};
const id=terms.order_id,subject="buyer-session";
const window={firstBlock:64411010,lastBlock:64411016};
const signer={allows:()=>true,signOnly:(r:{unsigned_transaction:string})=>payer.signTransaction(Transaction.from(r.unsigned_transaction)),
  submitWithinFeeBound:async()=>{throw Error("fixture never submits");}};
const rpc=async(method:string)=>{
  if(method==="eth_chainId")return "0x2105";
  if(method==="eth_call")return "0x"+BigInt(terms.amount_micro).toString(16).padStart(64,"0");
  throw Error("unexpected network read");
};
function approvals(t:BullFundedTerms){
  const one=(role:"buyer"|"seller")=>({role,owner_id:role+"-owner",installation_id:role==="buyer"?t.buyer_installation:t.seller_installation,
    wallet:role==="buyer"?t.payer:t.payee,order_digest:hash(t),receipt_id:role+"-approval"});
  return {buyer:one("buyer"),seller:one("seller")};
}
describe("durable original validity authorization",()=>{
  let dir:string,sql:TestSql,orders:BullFundedOrderStore,buyer:BullBaseBuyerWalletJournal,
    settlement:BullBaseSettlementWalletJournal,credit:BullBaseCreditWalletJournal,journal:BaseBullValidityJournal<string>;
  let now:number,observedBlock:number,expiresAtMs:number,active:boolean,changed:Partial<BaseValidityScope>,duringResolve:(()=>void)|undefined;
  function open(){
    sql=new TestSql();sql.db.close();sql.db=new DatabaseSync(join(dir,"wallet.sqlite"));
    const atomic=<T>(fn:()=>T)=>sql.transaction(fn);
    orders=new BullFundedOrderStore(sql,atomic,()=>now);
    buyer=new BullBaseBuyerWalletJournal(sql,atomic,orders,()=>now);
    settlement=new BullBaseSettlementWalletJournal(sql,atomic,()=>now);
    credit=new BullBaseCreditWalletJournal(sql,atomic,()=>now);
    journal=new BaseBullValidityJournal(sql,atomic,{
      resolve(s,entry,c){
        duringResolve?.();
        if(!active||s!==subject)return null;
        return {scope:{ownerId:"buyer-owner",installationId:terms.buyer_installation,hostId:"wallet-host",epoch:1,
          grantId:"original-sidecar-grant",enrollmentRef:hash("enrollment"),approvalRef:hash("explicit sidecar approval"),
          requestId:entry.request.request_id,candidateDigest:c.candidate_digest,transactionHash:c.transaction_hash,
          typedDataDigest:c.typed_data_digest,wallet:c.sender,expiresAtMs,...changed},observedBlock};
      },
    },()=>now);
  }
  function restart(){sql.db.close();open();}
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),"bull-validity-retention-"));now=(quote.expires_at_seconds-300)*1000;
    expiresAtMs=now+60000;observedBlock=window.firstBlock;active=true;changed={};duringResolve=undefined;open();
    orders.reserve(terms,approvals(terms));
  });
  afterEach(()=>{sql.db.close();rmSync(dir,{recursive:true,force:true});});
  async function approve(){
    const req=buyer.prepare(id,"approve",gas,quote,"2000",signer);
    const h=await buyer.sign(id,"approve",signer,rpc);
    return {req,h};
  }
  async function retainApproval(){
    await approve();const reserved=journal.reserve(subject,id,"approve",window);
    const claim=journal.claimAuthorization(subject,id,"approve")!;
    const {domain,types,value}=claim.typedData;
    const signature=await payer.signTypedData(domain,types,value);
    return {reserved,claim,signature};
  }
  it("retains exactly one original window and authorization across a file-backed restart",async()=>{
    const f=await retainApproval();
    expect(f.reserved.state).toBe("reserved");
    restart();
    expect(journal.claimAuthorization(subject,id,"approve")).toBeNull();
    expect(journal.status(id,"approve")?.state).toBe("authorization_claimed");
    const retained=journal.retainAuthorization(subject,id,"approve",f.claim.candidateDigest,f.signature);
    expect(retained).toMatchObject({state:"authorization_retained",authorizationRetained:true,submissionAuthorized:false,reservationDisposition:"retain"});
    restart();expect(journal.retainAuthorization(subject,id,"approve",f.claim.candidateDigest,f.signature)).toEqual(retained);
    expect(journal.reserve(subject,id,"approve",window)).toEqual(retained);
    expect(JSON.stringify(retained)).not.toContain(f.signature);
    expect("submit" in journal).toBe(false);
    expect(buyer.read(id,"approve")?.transaction_hash).toBe(retained.transactionHash);
    expect(orders.read(id)?.funding_tx).toBeNull();
  });
  it("rejects changed window, grant, enrollment, candidate digest and another subject",async()=>{
    const f=await retainApproval();
    expect(()=>journal.reserve(subject,id,"approve",{...window,lastBlock:window.lastBlock+1})).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    expect(()=>journal.retainAuthorization("another",id,"approve",f.claim.candidateDigest,f.signature)).toThrow();
    for(const c of [{epoch:2},{grantId:"replacement"},{approvalRef:hash("other approval")},{enrollmentRef:hash("other wallet")}]) {
      changed=c;expect(()=>journal.retainAuthorization(subject,id,"approve",f.claim.candidateDigest,f.signature)).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    }
    changed={};expect(()=>journal.retainAuthorization(subject,id,"approve",hash("wrong candidate"),f.signature)).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    expect(journal.status(id,"approve")?.authorizationRetained).toBe(false);
  });
  it("requires one original claim and the exact sender/digest; never retain arbitrary signatures",async()=>{
    await approve();const reserved=journal.reserve(subject,id,"approve",window);
    expect(()=>journal.retainAuthorization(subject,id,"approve",reserved.candidateDigest,"0x"+"00".repeat(65))).toThrow();
    const claim=journal.claimAuthorization(subject,id,"approve")!,{domain,types,value}=claim.typedData;
    const sig=await payer.signTypedData(domain,types,value),wrong=await other.signTypedData(domain,types,value);
    expect(()=>journal.retainAuthorization(subject,id,"approve",claim.candidateDigest,wrong)).toThrow("BULL_BASE_VALIDITY_SIGNATURE_REQUIRED");
    const altered=await payer.signTypedData(domain,types,{...value,transactionHash:"0x"+"aa".repeat(32)});
    expect(()=>journal.retainAuthorization(subject,id,"approve",claim.candidateDigest,altered)).toThrow("BULL_BASE_VALIDITY_SIGNATURE_REQUIRED");
    expect(journal.retainAuthorization(subject,id,"approve",claim.candidateDigest,sig).state).toBe("authorization_retained");
  });
  it("holds expired, revoked and lost authorization without extending or clearing the original",async()=>{
    const f=await retainApproval();active=false;
    expect(()=>journal.retainAuthorization(subject,id,"approve",f.claim.candidateDigest,f.signature)).toThrow();
    active=true;observedBlock=window.lastBlock+1;
    expect(journal.status(id,"approve",observedBlock)).toMatchObject({state:"expired_hold",reservationDisposition:"retain",submissionAuthorized:false});
    expect(()=>journal.claimAuthorization(subject,id,"approve")).toThrow();
    observedBlock=window.firstBlock;now=expiresAtMs;
    expect(()=>journal.retainAuthorization(subject,id,"approve",f.claim.candidateDigest,f.signature)).toThrow();
    expiresAtMs=now+60000;
    expect(()=>journal.reserve(subject,id,"approve",window)).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    restart();expect(journal.status(id,"approve")?.state).toBe("expired_hold");
  });
  it("does not authorize a retained approval after the original funding is finalized",async()=>{
    const f=await retainApproval();
    buyer.prepare(id,"fund",{...gas,nonce:gas.nonce+1},quote,"3000",signer);
    const funding=await buyer.sign(id,"fund",signer,rpc);
    await orders.confirmFunding(id,async()=>({agreement_id:"21",transaction_hash:funding,block_hash:"0x"+"ab".repeat(32),block_number:20}));
    expect(()=>journal.retainAuthorization(subject,id,"approve",f.claim.candidateDigest,f.signature)).toThrow();
    expect(journal.status(id,"approve")?.authorizationRetained).toBe(false);
  });
  it("denies a corrupt retained signature digest after restart",async()=>{
    const f=await retainApproval();
    journal.retainAuthorization(subject,id,"approve",f.claim.candidateDigest,f.signature);
    sql.exec("UPDATE bull_base_validity_journal_v1 SET signature_digest='broken' WHERE order_id=? AND slot='approve'",id);
    restart();expect(()=>journal.status(id,"approve")).toThrow("BULL_BASE_VALIDITY_JOURNAL_CORRUPT");
  });
  it("qualifies an original refund and credit-claim guard without any submit path",async()=>{
    await approve();
    buyer.prepare(id,"fund",{...gas,nonce:gas.nonce+1},quote,"3000",signer);
    const funding=await buyer.sign(id,"fund",signer,rpc);
    await orders.confirmFunding(id,async()=>({agreement_id:"21",transaction_hash:funding,block_hash:"0x"+"ab".repeat(32),block_number:20}));
    now=(terms.expires_at_seconds+1)*1000;expiresAtMs=now+60000;
    settlement.prepare(id,"refund",{...gas,nonce:gas.nonce+2,gas_limit:"100000"},"7000",signer);
    const refund=await settlement.sign(id,signer);
    const reserved=journal.reserve(subject,id,"settlement",window);
    expect(reserved.transactionHash).toBe(refund);
    const claim=journal.claimAuthorization(subject,id,"settlement")!,{domain,types,value}=claim.typedData;
    const signature=await payer.signTypedData(domain,types,value);
    const deferred=deferredPayment(orders.read(id)!,"refund",terms.payer);
    await orders.confirmBaseSettlement(id,deferred.rpc);
    expect(()=>journal.retainAuthorization(subject,id,"settlement",claim.candidateDigest,signature)).toThrow();
    const req=credit.prepare(id,{...gas,nonce:gas.nonce+3,gas_limit:"100000"},"9000",signer);
    const creditHash=await credit.sign(id,signer,{verifyExclusive:async()=>true},deferred.rpc);
    expect(()=>journal.reserve(subject,id,"claim",window)).toThrow("BULL_BASE_POOL_GUARD_REQUIRED");
    const pool={request_id:req.request_id,credit_digest:req.credit_digest,beneficiary:req.sender,asset:req.token,
      amount_micro:req.amount_micro,contract:terms.contract,storage_slot:"0x"+"dd".repeat(32),
      runtime_code_hash:"0x"+"ee".repeat(32),layout_ref:hash("synthetic independently checked layout"),
      finalized_block_hash:"0x"+"ff".repeat(32),finalized_block_number:window.firstBlock-1,beneficiary_nonce:gas.nonce+3};
    const creditPlan=journal.reserve(subject,id,"claim",window,pool);
    expect(creditPlan.transactionHash).toBe(creditHash);
    expect(()=>journal.reserve(subject,id,"claim",window,{...pool,storage_slot:"0x"+"cc".repeat(32)})).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    const typed=journal.claimAuthorization(subject,id,"claim")!;
    const signed=await payer.signTypedData(typed.typedData.domain,typed.typedData.types,typed.typedData.value);
    restart();expect(journal.retainAuthorization(subject,id,"claim",typed.candidateDigest,signed)).toMatchObject({submissionAuthorized:false,state:"authorization_retained"});
    expect(orders.read(id)?.terminal).toBeNull();
  });
  it("rejects reentrant original journal substitution during scope resolution before storing a candidate",async()=>{
    await approve();
    duringResolve=()=>{
      sql.exec("UPDATE bull_buyer_wallet_requests SET body='{}' WHERE order_id=? AND step='approve'",id);
      duringResolve=undefined;
    };
    expect(()=>journal.reserve(subject,id,"approve",window)).toThrow();
    expect(sql.exec("SELECT request_id FROM bull_base_validity_journal_v1")).toEqual([]);
  });
  it("maps malformed resolved scope, throwing resolver, and accessor-backed resolution to DomainError(409)",async()=>{
    await approve();
    const malformedJournal=new BaseBullValidityJournal(sql,fn=>sql.transaction(fn),{
      resolve:()=>({scope:{ownerId:"bad"} as never,observedBlock:window.firstBlock}),
    },()=>now);
    expect(()=>malformedJournal.reserve(subject,id,"approve",window)).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",status:409}),
    );

    const throwingJournal=new BaseBullValidityJournal(sql,fn=>sql.transaction(fn),{
      resolve:()=>{throw new Error("resolver-boom");},
    },()=>now);
    expect(()=>throwingJournal.reserve(subject,id,"approve",window)).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",status:409}),
    );

    let blockReads=0;
    const accessorResolved={scope:{ownerId:"buyer-owner"}} as never;
    Object.defineProperty(accessorResolved,"observedBlock",{
      enumerable:true,
      get(){ blockReads++; return window.firstBlock; },
    });
    const accessorJournal=new BaseBullValidityJournal(sql,fn=>sql.transaction(fn),{
      resolve:()=>accessorResolved,
    },()=>now);
    expect(()=>accessorJournal.reserve(subject,id,"approve",window)).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",status:409}),
    );
    expect(blockReads).toBe(0);
  });
  it("fails closed on non-positive, non-integer, or throwing clocks across reserve and status",async()=>{
    await approve();
    const reserved=journal.reserve(subject,id,"approve",window);
    expect(reserved.state).toBe("reserved");
    // Advance past expiry first so only a broken clock could revive it.
    now=expiresAtMs+10_000;
    expect(journal.status(id,"approve")?.state).toBe("expired_hold");
    for(const badNow of [0,-1,Number.NaN,Number.POSITIVE_INFINITY,1.5]){
      now=badNow;
      expect(()=>journal.reserve(subject,id,"approve",window)).toThrow(
        expect.objectContaining({code:"BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",status:409}),
      );
      expect(()=>journal.status(id,"approve")).toThrow(
        expect.objectContaining({code:"BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",status:409}),
      );
    }
    const throwingJournal=new BaseBullValidityJournal(sql,<T>(fn:()=>T)=>sql.transaction(fn),{
      resolve:()=>null,
    },()=>{throw new Error("clock unavailable");});
    expect(()=>throwingJournal.status(id,"approve")).toThrow(
      expect.objectContaining({code:"BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",status:409}),
    );
  });
});
