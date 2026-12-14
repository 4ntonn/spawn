import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { AbiCoder, Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, getBytes, keccak256 } from "ethers";
import { TestSql } from "./sql";
import { hash } from "../src/common";
import { bullHireChains, bullTermsHash } from "../src/external-work/bull-hire";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { requireBaseBullCrossRailMount } from "../src/external-work/bull-cross-rail-lock";
import { activeBullSharedSlots, indexOpenBullOrders } from "../src/external-work/bull-provider-capacity";
import { terms as fundedTermsFixture } from "./bull-base-signed-fixtures";
import { BullX402NonceJournal, type BullX402Offer, type BullX402QualifiedAdmissionProof, type BullX402AdmissionAuthority, type BullX402DispositionAuthority } from "../src/external-work/bull-x402-nonce";
import { bullX402ObservedCommitment } from "../src/external-work/bull-x402-commitment";
import { observeBullX402Lock, discoverBullX402Terminal, verifyBullX402CreditClaim, reconcileBullX402Disposition, type BullX402ApprovedLockPin } from "../src/external-work/bull-x402-lock";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";

// Opt-in isolated execution only. Ordinary protocol suite has six explicit
// skips; dedicated qualification workflow sets the three pinned local files.
// There is deliberately no configurable remote RPC, fork, key, or broadcaster.
const enabled = process.env.BULL_LOCAL_REPLAY === "1";
const base = bullHireChains.base;
const coder = AbiCoder.defaultAbiCoder();
const amount = 25_000_000n;
const fee = 1000n;
const createAbi = [
  "constructor(address treasury,address feeSigner,address escrow)",
  "function createAgreement(tuple(address payee,address asset,uint256 amount,uint64 expiry,bytes32 termsHash,tuple(uint8 kind,address target,bytes data,uint256 value)[] conditions) p,tuple(uint256 feeWei,uint64 expiry,bytes sig) q) payable returns(uint256)",
  "function release(uint256 id)", "function refund(uint256 id)",
  "function object(uint256 id,uint256 index)", "function attest(uint256 id,uint256 index)",
  "function claimTo(address asset,address to)",
  "function owed(address asset,address owner) view returns(uint256)",
  "function nextId() view returns(uint256)", "function feeSigner() view returns(address)",
  "function treasury() view returns(address)", "function escrow() view returns(address)",
  "function MAX_FEE() view returns(uint256)",
  "event AgreementCreated(uint256 indexed id,address indexed payer,address indexed payee,address asset,uint256 amount,uint64 expiry,bytes32 termsHash)",
  "event Claimed(address indexed asset,address indexed to,uint256 amount)",
];
const tokenAbi = [
  "function mint(address to,uint256 amount)", "function setBlocked(address to,bool value)",
  "function approve(address spender,uint256 amount) returns(bool)",
  "function balanceOf(address owner) view returns(uint256)", "function decimals() view returns(uint8)",
  "function allowance(address owner,address spender) view returns(uint256)",
];
const mockToken = `// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.34;
contract QualificationUSDC {
 mapping(address=>uint256) public balanceOf;
 mapping(address=>mapping(address=>uint256)) public allowance;
 mapping(address=>bool) public blocked;
 uint8 public constant decimals=6;
 event Transfer(address indexed from,address indexed to,uint256 value);
 event Approval(address indexed owner,address indexed spender,uint256 value);
 function mint(address to,uint256 amount) external {balanceOf[to]+=amount;emit Transfer(address(0),to,amount);}
 function setBlocked(address to,bool value) external {blocked[to]=value;}
 function approve(address spender,uint256 amount) external returns(bool){allowance[msg.sender][spender]=amount;emit Approval(msg.sender,spender,amount);return true;}
 function transfer(address to,uint256 amount) external returns(bool){move(msg.sender,to,amount);return true;}
 function transferFrom(address from,address to,uint256 amount) external returns(bool){require(allowance[from][msg.sender]>=amount);allowance[from][msg.sender]-=amount;move(from,to,amount);return true;}
 function move(address from,address to,uint256 amount) private {require(!blocked[to] && balanceOf[from]>=amount);balanceOf[from]-=amount;balanceOf[to]+=amount;emit Transfer(from,to,amount);}
}
`;
function sha256(hex:string) {return createHash("sha256").update(Buffer.from(hex.slice(2),"hex")).digest("hex");}
function file(name:string){const value=process.env[name];if(!value)throw Error("Missing local qualification file: "+name);return value;}
function compileToken(solc:string){
  const input={language:"Solidity",sources:{"QualificationUSDC.sol":{content:mockToken}},
    settings:{optimizer:{enabled:false},outputSelection:{"*":{"*":["evm.deployedBytecode.object"]}}}};
  const result=JSON.parse(execFileSync(solc,["--standard-json"],{input:JSON.stringify(input),encoding:"utf8",timeout:15000}));
  expect((result.errors??[]).filter((x:any)=>x.severity==="error")).toEqual([]);
  return "0x"+result.contracts["QualificationUSDC.sol"].QualificationUSDC.evm.deployedBytecode.object;
}
async function loopbackPort(){
  const server=createServer();
  return new Promise<number>((resolve,reject)=>{
    server.on("error",reject);
    server.listen(0,"127.0.0.1",()=>{
      const a=server.address();if(!a||typeof a==="string"){server.close();reject(Error("no local port"));return;}
      server.close(e=>e?reject(e):resolve(a.port));
    });
  });
}
function assertRecompiledDeployment(source:any,runtime:string,expectedWords:string[]){
  const template=Buffer.from(source.runtimeBytecode.recompiledBytecode.slice(2),"hex"),actual=Buffer.from(runtime.slice(2),"hex");
  expect(actual.length).toBe(template.length);
  const ranges=Object.values(source.runtimeBytecode.immutableReferences??{}).flat() as {start:number;length:number}[];
  expect(ranges.length).toBeGreaterThan(0);
  const seen=new Set<string>(),mask=new Uint8Array(actual.length);
  for(const {start,length} of ranges){
    expect(Number.isSafeInteger(start)&&start>=0&&length===32&&start+length<=actual.length).toBe(true);
    expect(mask.slice(start,start+length).every(x=>x===0)).toBe(true);
    mask.fill(1,start,start+length);
    const value=actual.subarray(start,start+length).toString("hex");expect(expectedWords).toContain(value);seen.add(value);
  }
  expect([...seen].sort()).toEqual([...new Set(expectedWords)].sort());
  for(let i=0;i<actual.length;i++)if(!mask[i]&&actual[i]!==template[i])throw Error("runtime mismatch outside immutable at "+i);
}
describe.skipIf(!enabled)("actual isolated Base v5 x402 contract replay (synthetic USDC, no public RPC)",()=>{
  let processHandle:ChildProcess|undefined,provider:JsonRpcProvider|undefined;
  let rpc:BullBaseRpc,agreement:Contract,token:Contract;
  let payer:any,payee:any,arbiter:any,caller:any,alternate:any,treasury:any,escrow:any,feeSigner:Wallet|ReturnType<typeof Wallet.createRandom>;
  let payerAddress:string,payeeAddress:string,arbiterAddress:string,alternateAddress:string;
  const receiptInterface=new Interface(createAbi);
  let number=0;
  async function latest(){
    const block=await rpc("eth_getBlockByNumber",["latest",false]) as {timestamp:string;number:string};
    return Number(BigInt(block.timestamp));
  }
  async function finalize(){await rpc("anvil_mine",["0x60","0x1"]);}
  async function advance(time:number){await rpc("evm_setNextBlockTimestamp",[time]);await rpc("evm_mine",[]);}
  async function send(tx:Promise<any>){const r=await (await tx).wait();expect(r.status).toBe(1);return r;}
  beforeAll(async()=>{
    const anvil=file("BULL_ANVIL_BIN"),solc=file("BULL_SOLC_BIN"),source=JSON.parse(readFileSync(file("BULL_AGREEMENT_SOURCE"),"utf8"));
    expect(source.chainId).toBe("8453");
    expect(source.address.toLowerCase()).toBe(base.agreement);
    expect(source.match).toBe("match");expect(source.creationMatch).toBe("match");expect(source.runtimeMatch).toBe("match");
    expect(sha256(source.creationBytecode.recompiledBytecode)).toBe("93cf12ae3454cda731f0755a3e7acd5a50d915dde9d014419a53a1bdfb67770b");
    expect(sha256(source.runtimeBytecode.recompiledBytecode)).toBe("78683f9f70fe99b1990158d2332ea06fd6ba4b33546b97a1e8712e6cddc18c6f");
    expect(sha256(source.runtimeBytecode.onchainBytecode)).toBe("00e9195303797aa9fc0837d0f5f9660db5e7f65ec3f1c6156f7acf6fbdcff9dc");
    const port=await loopbackPort();
    // Ephemeral test-only identities. Never print mnemonic/private keys.
    const seed=Wallet.createRandom().mnemonic!.phrase;
    processHandle=spawn(anvil,["--host","127.0.0.1","--port",String(port),"--chain-id","8453","--accounts","8","--balance","1000","--mnemonic",seed,"--silent"],{stdio:"ignore"});
    const url="http://127.0.0.1:"+port;
    provider=new JsonRpcProvider(url,8453,{staticNetwork:true,cacheTimeout:-1,pollingInterval:25});
    for(let i=0;i<100;i++){
      try{const reply=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"eth_chainId",params:[]}),signal:AbortSignal.timeout(250)});
        if((await reply.json()).result==="0x2105")break;}catch{}
      if(i===99)throw Error("local Anvil did not start");
      await new Promise(r=>setTimeout(r,50));
    }
    rpc=(method,params)=>provider!.send(method,[...params]);
    expect(await rpc("eth_chainId",[])).toBe("0x2105");
    [payer,payee,arbiter,caller,alternate,treasury,escrow]=await Promise.all(Array.from({length:7},(_,i)=>provider!.getSigner(i)));
    [payerAddress,payeeAddress,arbiterAddress,alternateAddress]=await Promise.all([payer,payee,arbiter,alternate].map(s=>s.getAddress().then((a:string)=>a.toLowerCase())));
    feeSigner=Wallet.createRandom();
    expect(await rpc("eth_getCode",[base.agreement,"latest"])).toBe("0x");
    expect(await rpc("eth_getCode",[base.token,"latest"])).toBe("0x");
    const treasuryAddress=(await treasury.getAddress()).toLowerCase(),escrowAddress=(await escrow.getAddress()).toLowerCase();
    const deployed=await new ContractFactory(createAbi,source.creationBytecode.recompiledBytecode,payer)
      .deploy(treasuryAddress,feeSigner.address,escrowAddress);
    await deployed.waitForDeployment();
    const deployedAddress=await deployed.getAddress();
    const runtime=await rpc("eth_getCode",[deployedAddress,"latest"]) as string;
    const word=(v:string|bigint)=>BigInt(v).toString(16).padStart(64,"0");
    assertRecompiledDeployment(source,runtime,[word(treasuryAddress),word(feeSigner.address),word(escrowAddress),word(500000000000000000n)]);
    // Transplant only the independently checked local runtime and constructor
    // storage into the pinned addresses so production verifier code is tested
    // unchanged. Not a fork, not the mainnet immutable configuration.
    await rpc("anvil_setCode",[base.agreement,runtime]);
    for(let i=0;i<16;i++){
      const slot="0x"+i.toString(16).padStart(64,"0");
      const value=await rpc("eth_getStorageAt",[deployedAddress,slot,"latest"]);
      await rpc("anvil_setStorageAt",[base.agreement,slot,value]);
    }
    await rpc("anvil_setCode",[base.token,compileToken(solc)]);
    agreement=new Contract(base.agreement,createAbi,payer);
    token=new Contract(base.token,tokenAbi,payer);
    expect(await agreement.nextId()).toBe(1n);
    expect((await agreement.feeSigner()).toLowerCase()).toBe(feeSigner.address.toLowerCase());
    expect((await agreement.treasury()).toLowerCase()).toBe(treasuryAddress);
    expect((await agreement.escrow()).toLowerCase()).toBe(escrowAddress);
    expect(await agreement.MAX_FEE()).toBe(500000000000000000n);
    expect(await token.decimals()).toBe(6n);
    console.log("BULL_LOCAL_REPLAY_SOURCE "+JSON.stringify({chain_id:8453,network:"isolated_loopback_not_fork",creation_sha256:sha256(source.creationBytecode.recompiledBytecode),local_runtime_sha256:sha256(runtime),onchain_runtime_sha256:sha256(source.runtimeBytecode.onchainBytecode),compiler:"0.8.34+commit.80d5c536",local_immutables_only:true,synthetic_token:true,live_effects:false}));
  },60000);
  afterAll(()=>{provider?.destroy();processHandle?.kill("SIGTERM");});
  it.each([["release",false,false],["release",true,false],["refund",false,false],["refund",true,false],["release",true,"unless"],["release",true,"attest"]] as const)
  ("executes actual %s, deferred=%s, competing=%s and reproduces original across restart",async(kind,deferred,competing)=>{
    const dir=mkdtempSync(join(tmpdir(),"bull-local-x402-")),db=join(dir,"original.sqlite");
    let sql:TestSql|undefined;
    const initial=await latest();
    let hostNow=initial;
    const window=7200,end=initial+window,expiry=end+172800,nonce="local_x402_case_"+(++number);
    const request:BullX402Offer={
      request_id:"local-"+number,buyer_installation:"local-buyer",seller_installation:"local-seller",payer:payerAddress,
      service_revision:hash("local-service"),request_digest:hash("local-request-"+number),
      issued_at_seconds:initial,expires_at_seconds:initial+3600,
      requirements:{scheme:"bull-agreement",network:"eip155:8453",asset:base.token,amount:String(amount),payTo:payeeAddress,maxTimeoutSeconds:3600,
        extra:{nonce,arbiter:arbiterAddress,windowSeconds:window,maxWindowSeconds:86400,resource:hash("local-resource-"+number)}},
    };
    const authority={allows:()=>true};
    const open=()=>{const opened=new TestSql();opened.db.close();opened.db=new DatabaseSync(db);sql=opened;return new BullX402NonceJournal(opened,fn=>opened.transaction(fn),()=>hostNow*1000);};
    const openOrders=()=>{const opened=sql!;return new BullFundedOrderStore(opened,fn=>opened.transaction(fn),()=>hostNow*1000);};
    try{
      let journal=open();
      const issued=journal.issue(request,authority);
      const terms=bullX402ObservedCommitment({payTo:payeeAddress,nonce,resource:request.requirements.extra.resource});
      await send(token.mint(payerAddress,amount));
      await send(token.approve(base.agreement,amount));
      const beforePayer=await token.balanceOf(payerAddress) as bigint,beforeEscrow=await token.balanceOf(base.agreement) as bigint;
      const conditions=[[5,arbiterAddress,"0x",end]];
      const params=[payeeAddress,base.token,amount,expiry,terms,conditions];
      const quoteExpiry=initial+3600;
      const conditionsHash=keccak256(coder.encode(["tuple(uint8 kind,address target,bytes data,uint256 value)[]"],[conditions]));
      const qh=keccak256(coder.encode(["uint256","address","address","address","address","uint256","uint64","bytes32","bytes32","uint256","uint64"],
        [8453n,base.agreement,payerAddress,payeeAddress,base.token,amount,expiry,terms,conditionsHash,fee,quoteExpiry]));
      const sig=await feeSigner.signMessage(getBytes(qh));
      const quote=[fee,quoteExpiry,sig];
      const funded=await send(agreement.createAgreement(params,quote,{value:fee,gasLimit:2000000}));
      const events=funded.logs.filter((l:any)=>l.address.toLowerCase()===base.agreement)
        .map((l:any)=>receiptInterface.parseLog(l)).filter((e:any)=>e?.name==="AgreementCreated");
      expect(events).toHaveLength(1);
      const id=String(events[0].args.id);
      expect(await token.balanceOf(payerAddress)).toBe(beforePayer-amount);
      expect(await token.balanceOf(base.agreement)).toBe(beforeEscrow+amount);
      // Keep both negative calls economically executable. The original transfer
      // consumed its allowance; replenishing amount+1 removes balance and
      // allowance failure as alternative explanations for rejection.
      await send(token.mint(payerAddress,amount+1n));
      await send(token.approve(base.agreement,amount+1n));
      expect(await token.balanceOf(payerAddress)).toBeGreaterThanOrEqual(amount+1n);
      expect(await token.allowance(payerAddress,base.agreement)).toBe(amount+1n);
      // Different signed quote expiry gives a fresh, unused quote over the
      // identical parameters. A successful static call proves the rest of
      // the creation path is executable and does not consume this quote.
      const freshQuoteExpiry=quoteExpiry+1;
      const freshQh=keccak256(coder.encode(["uint256","address","address","address","address","uint256","uint64","bytes32","bytes32","uint256","uint64"],
        [8453n,base.agreement,payerAddress,payeeAddress,base.token,amount,expiry,terms,conditionsHash,fee,freshQuoteExpiry]));
      expect(freshQh).not.toBe(qh);
      const freshQuote=[fee,freshQuoteExpiry,await feeSigner.signMessage(getBytes(freshQh))];
      const nextId=await agreement.nextId();
      expect(await agreement.createAgreement.staticCall(params,freshQuote,{value:fee})).toBe(nextId);
      // Replay must fail even though allowance and principal are sufficient.
      await expect(agreement.createAgreement.staticCall(params,quote,{value:fee})).rejects.toThrow();
      // Substitution uses the unused quote, not the already-consumed one.
      const changed=[...params];changed[2]=amount+1n;
      await expect(agreement.createAgreement.staticCall(changed,freshQuote,{value:fee})).rejects.toThrow();
      // A separately signed positive control for the changed amount excludes
      // amount-specific token/contract constraints as the cause of rejection.
      const changedQh=keccak256(coder.encode(["uint256","address","address","address","address","uint256","uint64","bytes32","bytes32","uint256","uint64"],
        [8453n,base.agreement,payerAddress,payeeAddress,base.token,amount+1n,expiry,terms,conditionsHash,fee,freshQuoteExpiry]));
      expect(await agreement.createAgreement.staticCall(changed,[fee,freshQuoteExpiry,await feeSigner.signMessage(getBytes(changedQh))],{value:fee})).toBe(nextId);
      expect(await agreement.createAgreement.staticCall(params,freshQuote,{value:fee})).toBe(nextId);
      expect(await agreement.nextId()).toBe(nextId);
      expect(await token.balanceOf(base.agreement)).toBe(beforeEscrow+amount);
      const reservation=journal.reserve({nonce,offer_digest:issued.offer_digest,candidate:{agreement_id:id,funding_transaction_hash:funded.hash}},authority);
      const pin:BullX402ApprovedLockPin={offer_digest:issued.offer_digest,reservation_id:reservation.reservation_id!,terms_hash:terms,
        window_ends_at_seconds:end,agreement_expires_at_seconds:expiry,minimum_remaining_window_seconds:6000,minimum_refund_delay_seconds:172800};
      // Lose the local database connection before verifying the original.
      sql!.db.close();journal=open();
      await finalize();
      const lock=await observeBullX402Lock(journal,nonce,authority,()=>pin,rpc);
      expect(lock).toMatchObject({lock:{agreement_id:id,transaction_hash:funded.hash},state:{status:"open",objected:false},principal_lock_observed:true,authorized_to_serve:false});
      expect(await discoverBullX402Terminal(journal,nonce,authority,()=>pin,rpc)).toBeNull();
      // Real local lock observation + real co-located journals. The host
      // proof resolver and queue below are TEST FIXTURES, not independent
      // production qualification, native service execution, or fee authority.
      const orders=openOrders();
      indexOpenBullOrders(sql!);
      const mount=requireBaseBullCrossRailMount(sql!);
      sql!.exec("CREATE TABLE IF NOT EXISTS local_admission_fixture_jobs(id TEXT PRIMARY KEY NOT NULL)");
      const countJobs=()=>Number(sql!.db.prepare("SELECT COUNT(*) AS n FROM local_admission_fixture_jobs").get()!.n);
      const enqueue=(jobId:string)=>{sql!.exec("INSERT INTO local_admission_fixture_jobs(id) VALUES(?)",jobId);return jobId;};
      let freshAllowed=true,proofHash:string|null=null;
      const admissionAuthority:BullX402AdmissionAuthority={
        ...authority,
        admits:(offer,candidate,proof)=>freshAllowed && proofHash===hash(proof) &&
          offer.request_digest===request.request_digest && candidate.funding_transaction_hash===funded.hash,
      };
      const resolveFixtureProof=async():Promise<BullX402QualifiedAdmissionProof|null>=>{
        const observed=await observeBullX402Lock(journal,nonce,authority,()=>pin,rpc);
        if(!observed || observed.state.status!=="open" || observed.state.objected)return null;
        hostNow=await latest();
        const validUntil=Math.min(hostNow+60,request.expires_at_seconds,observed.window_ends_at_seconds-1);
        if(hostNow>=validUntil)return null;
        const proof:BullX402QualifiedAdmissionProof={
          schema:"spawn.bull-x402-qualified-admission.v1",
          offer_digest:observed.offer_digest,reservation_id:observed.reservation_id,
          agreement_id:observed.lock.agreement_id,funding_transaction_hash:observed.lock.transaction_hash,
          approved_plan_digest:observed.plan_digest,lock_observation_digest:observed.evidence_digest,
          commitment_evidence_digest:hash("LOCAL TEST FIXTURE ONLY commitment evidence"),
          chain_qualification_digest:hash("LOCAL TEST FIXTURE ONLY chain qualification"),
          service_scope_evidence_digest:hash("LOCAL TEST FIXTURE ONLY service scope"),
          fee_authority_digest:hash("LOCAL TEST FIXTURE ONLY fee authority"),
          mount_audit_digest:hash(mount),verified_at_seconds:hostNow,valid_until_seconds:validUntil,
          window_ends_at_seconds:observed.window_ends_at_seconds,agreement_expires_at_seconds:observed.agreement_expires_at_seconds,
        };
        proofHash=hash(proof);
        return proof;
      };
      let fixtureJob:string|null=null;
      let fixtureWorkTerminal=false;
      const dispositionAuthority:BullX402DispositionAuthority={...authority,
        qualifyDisposition:(original,proof)=>{
          if(original.job_id!==fixtureJob||original.job_id&&!fixtureWorkTerminal||
            proof.lock.transaction_hash!==funded.hash||proof.plan_digest!==hash(pin))return null;
          return {chain_qualification_digest:hash("LOCAL FIXTURE ONLY chain disposition"),
            fee_reconciliation_digest:hash("LOCAL FIXTURE ONLY fee reconciliation"),
            work_disposition_digest:hash(["LOCAL FIXTURE ONLY terminal work",original.job_id]),
            mount_audit_digest:hash(mount)};
        }};
      // Both handles intentionally use the same isolated node. The host
      // authority above is a fixture, NOT independent RPC administration.
      const secondary:BullBaseRpc=async(m,p)=>rpc(m,p);
      const occupied=()=>activeBullSharedSlots(sql!,request.seller_installation);
      expect(occupied()).toBe(1);
      expect(await reconcileBullX402Disposition(journal,nonce,dispositionAuthority,()=>pin,rpc,secondary)).toBeNull();
      expect(occupied()).toBe(1);
      if(kind==="release"&&!deferred){
        // Reserve a second order identity without any transaction. The real
        // retained x402 funding hash must not bind to that other rail.
        const {commitment:_commitment,terms_hash:_termsHash,...selected}=fundedTermsFixture;
        const selection={...selected,order_id:"local-cross-rail-"+number,expires_at_seconds:expiry};
        const commitment=hash(selection);
        const other={...selection,commitment,terms_hash:bullTermsHash("base",commitment)};
        const orderDigest=hash(other);
        orders.reserve(other,{
          buyer:{role:"buyer",owner_id:"fixture-buyer-owner",installation_id:other.buyer_installation,wallet:other.payer,order_digest:orderDigest,receipt_id:"buyer-approval"},
          seller:{role:"seller",owner_id:"fixture-seller-owner",installation_id:other.seller_installation,wallet:other.payee,order_digest:orderDigest,receipt_id:"seller-approval"},
        });
        expect(()=>orders.bindFundingTransaction(other.order_id,funded.hash)).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
        expect(orders.read(other.order_id)?.funding_tx).toBeNull();
        // Even an actual observation cannot be treated as a qualified proof.
        await expect(journal.admitWork(nonce,admissionAuthority,async()=>lock,enqueue)).rejects.toThrow("BULL_X402_INVALID_INPUT");
        expect(countJobs()).toBe(0);
        await expect(journal.admitWork(nonce,admissionAuthority,async()=>{
          const proof=await resolveFixtureProof();expect(proof).not.toBeNull();freshAllowed=false;return proof;
        },enqueue)).rejects.toThrow("BULL_X402_ADMISSION_AUTHORITY_REQUIRED");
        expect(countJobs()).toBe(0);
        freshAllowed=true;
        // Generic callback failures use the stable domain error. The
        // transaction must still roll back the fixture's attempted insert.
        await expect(journal.admitWork(nonce,admissionAuthority,resolveFixtureProof,id=>{
          enqueue(id);throw Error("fixture enqueue interrupted");
        })).rejects.toThrow("BULL_X402_ORIGINAL_JOB_REQUIRED");
        expect(countJobs()).toBe(0);
        expect(journal.read(nonce,authority)?.status).toBe("original_candidate_held");
        const admitted=await journal.admitWork(nonce,admissionAuthority,resolveFixtureProof,enqueue);
        expect(admitted).toMatchObject({status:"original_consumed",replay:false,authorized_to_serve:false,authorized_to_spend:false,
          admission:{proof:{offer_digest:issued.offer_digest,reservation_id:reservation.reservation_id,agreement_id:id,funding_transaction_hash:funded.hash}}});
        fixtureJob=admitted.admission!.job_id;
        expect(countJobs()).toBe(1);
        sql!.db.close();journal=open();
        const recoveredJob=await journal.admitWork(nonce,admissionAuthority,async()=>{throw Error("unexpected reverify");},()=>{throw Error("unexpected enqueue");});
        expect(recoveredJob).toMatchObject({status:"original_consumed",replay:true,admission:admitted.admission,authorized_to_serve:false,authorized_to_spend:false});
        expect(countJobs()).toBe(1);
        expect(()=>openOrders().bindFundingTransaction(other.order_id,funded.hash)).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
      }
      await expect((agreement.connect(caller) as Contract).release.staticCall(id)).rejects.toThrow();
      await expect((agreement.connect(caller) as Contract).refund.staticCall(id)).rejects.toThrow();
      await expect((agreement.connect(caller) as Contract).object.staticCall(id,0)).rejects.toThrow();
      if(kind==="refund"){
        await send((agreement.connect(arbiter) as Contract).object(id,0));
        await finalize();
        expect((await observeBullX402Lock(journal,nonce,authority,()=>pin,rpc))?.state).toEqual({status:"open",objected:true});
        // Actual finalized objection is ineligible for the test host resolver.
        expect(await resolveFixtureProof()).toBeNull();
        await expect(journal.admitWork(nonce,admissionAuthority,resolveFixtureProof,enqueue)).rejects.toThrow("BULL_X402_INVALID_INPUT");
        expect(countJobs()).toBe(0);
        await advance(end);
        await expect((agreement.connect(caller) as Contract).release.staticCall(id)).rejects.toThrow();
        await expect((agreement.connect(caller) as Contract).refund.staticCall(id)).rejects.toThrow();
      }
      const recipient=kind==="release"?payeeAddress:payerAddress;
      const beforeRecipient=await token.balanceOf(recipient) as bigint;
      if(deferred)await send(token.setBlocked(recipient,true));
      await advance(kind==="release"?end:expiry+1);
      await expect((agreement.connect(arbiter) as Contract).object.staticCall(id,0)).rejects.toThrow();
      const terminal=await send((agreement.connect(caller) as Contract)[kind](id,{gasLimit:1000000}));
      await finalize();
      const observation=await discoverBullX402Terminal(journal,nonce,authority,()=>pin,rpc);
      expect(observation).toMatchObject({lock:{agreement_id:id,transaction_hash:funded.hash},
        terminal:{kind,transaction_hash:terminal.hash,recipient,amount_micro:String(amount),disposition:deferred?"deferred_credit_observed":"principal_transfer_observed"},
        principal_transfer_observed:!deferred,deferred_credit_observed:deferred,settlement_verified:false,authorized_to_serve:false,authorized_to_spend:false});
      expect(await token.balanceOf(recipient)).toBe(beforeRecipient+(deferred?0n:amount));
      expect(await token.balanceOf(base.agreement)).toBe(beforeEscrow+(deferred?amount:0n));
      expect(await agreement.owed(base.token,recipient)).toBe(deferred?amount:0n);
      let claimHash:string|null=null;
      hostNow=await latest();
      if(deferred||fixtureJob){
        expect(await reconcileBullX402Disposition(journal,nonce,dispositionAuthority,()=>pin,rpc,secondary)).toBeNull();
        expect(occupied()).toBe(1);
      }
      // Create a second independently funded agreement with the same pooled
      // beneficiary. This is a real contract effect, not a fabricated log.
      if(competing){
        const now=await latest(), nextEnd=now+window, nextExpiry=nextEnd+172800;
        const nextTerms=bullX402ObservedCommitment({payTo:payeeAddress,nonce:nonce+"_second",resource:request.requirements.extra.resource});
        const nextConditions=competing==="attest"?[[1,arbiterAddress,"0x",0]]:[[5,arbiterAddress,"0x",nextEnd]];
        const nextParams=[payeeAddress,base.token,amount,nextExpiry,nextTerms,nextConditions];
        const nextQuoteExpiry=now+3600;
        const nextConditionsHash=keccak256(coder.encode(["tuple(uint8 kind,address target,bytes data,uint256 value)[]"],[nextConditions]));
        const nextQh=keccak256(coder.encode(["uint256","address","address","address","address","uint256","uint64","bytes32","bytes32","uint256","uint64"],
          [8453n,base.agreement,payerAddress,payeeAddress,base.token,amount,nextExpiry,nextTerms,nextConditionsHash,fee,nextQuoteExpiry]));
        await send(token.mint(payerAddress,amount));await send(token.approve(base.agreement,amount));
        const second=await send(agreement.createAgreement(nextParams,[fee,nextQuoteExpiry,await feeSigner.signMessage(getBytes(nextQh))],{value:fee,gasLimit:2000000}));
        const secondEvent=second.logs.filter((l:any)=>l.address.toLowerCase()===base.agreement).map((l:any)=>receiptInterface.parseLog(l)).find((e:any)=>e?.name==="AgreementCreated");
        expect(secondEvent).toBeDefined();expect(String(secondEvent.args.id)).not.toBe(id);
        if(competing==="attest")await send((agreement.connect(arbiter) as Contract).attest(secondEvent.args.id,0,{gasLimit:1000000}));
        else await advance(nextEnd);
        await send((agreement.connect(caller) as Contract).release(secondEvent.args.id,{gasLimit:1000000}));
        await finalize();expect(await agreement.owed(base.token,recipient)).toBe(2n*amount);
      }
      if(deferred){
        const beneficiary=kind==="release"?payee:payer;
        const beforeAlternate=await token.balanceOf(alternateAddress) as bigint;
        await expect((agreement.connect(caller) as Contract).claimTo.staticCall(base.token,alternateAddress)).rejects.toThrow();
        const claim=await send((agreement.connect(beneficiary) as Contract).claimTo(base.token,alternateAddress,{gasLimit:1000000}));
        claimHash=claim.hash;
        // A mined but unfinalized claim is not yet a qualifying original.
        expect(await verifyBullX402CreditClaim(journal,nonce,authority,()=>pin,claim.hash,alternateAddress,rpc)).toBeNull();
        expect(await token.balanceOf(alternateAddress)).toBe(beforeAlternate+(competing?2n:1n)*amount);
        expect(await agreement.owed(base.token,recipient)).toBe(0n);
        expect(await token.balanceOf(base.agreement)).toBe(beforeEscrow);
        await expect((agreement.connect(beneficiary) as Contract).claimTo.staticCall(base.token,alternateAddress)).rejects.toThrow();
        await send(token.setBlocked(recipient,false));await finalize();
      }
      await expect((agreement.connect(caller) as Contract).release.staticCall(id)).rejects.toThrow();
      await expect((agreement.connect(caller) as Contract).refund.staticCall(id)).rejects.toThrow();
      sql!.db.close();journal=open();
      const recovered=await discoverBullX402Terminal(journal,nonce,authority,()=>pin,rpc);
      expect(recovered?.terminal).toEqual(observation?.terminal);
      expect(recovered?.credit_claim_qualified).toBe(false);
      if(claimHash){
        const verify=verifyBullX402CreditClaim;
        const args=[journal,nonce,authority,()=>pin,claimHash,alternateAddress,rpc] as const;
        const result=await verify(...args);
        if(competing){expect(result).toBeNull();}
        else{
          expect(result).toMatchObject({offer_digest:issued.offer_digest,reservation_id:reservation.reservation_id,
            lock:{agreement_id:id,transaction_hash:funded.hash},
            claim:{transaction_hash:claimHash,recipient:alternateAddress,amount_micro:String(amount)},
            credit_claim_qualified:true,settlement_verified:false,authorized_to_serve:false,authorized_to_spend:false,replacement_authorized:false});
          if(!result)throw Error("missing exact original claim proof");
          expect(result.claim.transaction_index).toBeTypeOf("number");
          sql!.db.close();journal=open();
          expect(await verify(journal,nonce,authority,()=>pin,claimHash,alternateAddress,rpc)).toMatchObject({claim:result.claim,credit_claim_qualified:true});
          // Wrong destination cannot qualify even for the same real hash.
          await expect(verify(journal,nonce,authority,()=>pin,claimHash,recipient,rpc)).rejects.toThrow();
          expect(await verify(journal,nonce,authority,()=>pin,"0x"+"e".repeat(64),alternateAddress,rpc)).toBeNull();
          let revoked=false;
          const revocable={allows:()=>!revoked};
          const revokeRpc:BullBaseRpc=async(method,params)=>{
            const value=await rpc(method,params);
            if(method==="eth_getTransactionByHash" && params[0]===claimHash)revoked=true;
            return value;
          };
          await expect(verify(journal,nonce,revocable,()=>pin,claimHash,alternateAddress,revokeRpc)).rejects.toThrow();
          expect(revoked).toBe(true);
          expect(journal.read(nonce,authority)?.candidate?.funding_transaction_hash).toBe(funded.hash);
        }
      }
      expect(journal.read(nonce,authority)?.candidate?.funding_transaction_hash).toBe(funded.hash);
      if(fixtureJob){
        hostNow=await latest();
        const history=await journal.admitWork(nonce,admissionAuthority,async()=>{throw Error("unexpected post-terminal reverify");},()=>{throw Error("unexpected post-terminal enqueue");});
        expect(history).toMatchObject({status:"original_consumed",replay:true,admission:{job_id:fixtureJob},authorized_to_serve:false,authorized_to_spend:false});
        expect(countJobs()).toBe(1);
      }else expect(countJobs()).toBe(0);
      hostNow=await latest();
      fixtureWorkTerminal=true;
      const claimPin=claimHash?{transaction_hash:claimHash,recipient:alternateAddress}:null;
      const retainedDisposition=await reconcileBullX402Disposition(journal,nonce,dispositionAuthority,()=>pin,rpc,secondary,claimPin);
      if(competing){
        expect(retainedDisposition).toBeNull();
        expect(occupied()).toBe(1);
        expect(journal.read(nonce,authority)?.disposition).toBeUndefined();
      }else{
        expect(retainedDisposition).toMatchObject({status:"original_disposed",replay:false,disposition:{
          job_id:fixtureJob,proof:{lock:{agreement_id:id,transaction_hash:funded.hash},
          terminal:{transaction_hash:terminal.hash,kind},claim:claimHash?{transaction_hash:claimHash,recipient:alternateAddress}:null}},
          authorized_to_spend:false,authorized_to_serve:false});
        expect(occupied()).toBe(0);
        sql!.db.close();journal=open();
        const absent=async()=>{throw Error("historical disposition must not query RPC");};
        expect(await reconcileBullX402Disposition(journal,nonce,dispositionAuthority,()=>pin,absent,async()=>absent(),claimPin))
          .toEqual({...retainedDisposition,replay:true});
        expect(occupied()).toBe(0);
        if(!fixtureJob)await expect(journal.admitWork(nonce,admissionAuthority,async()=>{throw Error("disposed original must not verify");},enqueue))
          .rejects.toThrow("BULL_X402_ORIGINAL_DISPOSED");
        if(fixtureJob)expect(countJobs()).toBe(1);
      }
      expect(()=>journal.reserve({nonce,offer_digest:issued.offer_digest,candidate:{agreement_id:"9999",funding_transaction_hash:"0x"+"f".repeat(64)}},authority)).toThrow();
      console.log("BULL_LOCAL_REPLAY_CASE "+JSON.stringify({kind,deferred,competing,agreement_id:id,funding_tx:funded.hash,terminal_tx:terminal.hash,claim_tx:claimHash,principal_micro:String(amount),terminal_block:terminal.blockNumber,original_recovered:true,admission_fixture_job:fixtureJob,admission_authority_fixture_only:true,retained_disposition:retainedDisposition?.disposition?.disposition_digest??null,capacity_slots:occupied(),disposition_authority_fixture_only:true,live_effects:false}));
    }finally{sql?.db.close();rmSync(dir,{recursive:true,force:true});}
  },120000);
});
