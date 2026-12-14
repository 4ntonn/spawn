import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {Wallet} from "ethers/wallet";
import {Transaction} from "ethers/transaction";
import {hash} from "../src/common";
import {CircleHumanBullBuyer} from "../src/external-work/circle-human-bull-buyer";
import {BaseBullSigningMandates,type BaseBullSigningScope} from "../src/external-work/bull-base-signing-mandate";
import {BullFundedOrderStore} from "../src/external-work/bull-funded-order";
import {BullBaseBuyerWalletJournal} from "../src/external-work/bull-base-buyer-wallet";
import {terms,quote} from "./bull-base-signed-fixtures";
import {CircleHumanWalletProvisioning,type CircleHumanWalletHost,type CircleHumanProfile} from "../src/external-work/circle-human-wallet";
import {TestSql} from "./sql";
const walletId="c4d1da72-111e-4d52-bdbf-2e74a2d803d5",setId="c4d1da72-111e-4d52-bdbf-2e74a2d803d6",challengeId="c4d1da72-111e-4d52-bdbf-2e74a2d803d7";
const address="0x"+"42".repeat(20),owner="owner-1",subject="session-1",apiKey="fixture-api-key";
const session={userToken:"fixture-user-token",encryptionKey:"fixture-encryption-key"};
describe("human Circle original user and wallet provisioning",()=>{
  let dir:string,sql:TestSql,store:CircleHumanWalletProvisioning<string>,profile:CircleHumanProfile;
  let userId:string|null,refId:string|null,initBody:unknown,created:boolean,complete:boolean,active:boolean,
    account:string,sessionRef:string,approved:boolean,loseUser:boolean,loseInit:boolean,afterPost:(()=>void)|undefined,
    mutateWallet:Record<string,unknown>,duplicate:boolean,challengePending:boolean,walletAddress:string;
  const calls:{method:string;path:string;body:unknown}[]=[];
  const wallet=()=>({id:walletId,walletSetId:setId,address:walletAddress,blockchain:profile,userId,refId,
    accountType:"EOA",custodyType:"ENDUSER",state:"LIVE",...mutateWallet});
  const fetch:CircleHumanWalletHost<string>["fetch"]=async(url,init)=>{
    expect(init.redirect).toBe("manual");expect(init.cache).toBe("no-store");expect(init.credentials).toBe("omit");
    const headers=new Headers(init.headers);expect(headers.get("Authorization")).toBe("Bearer "+apiKey);
    const path=url.replace("https://api.circle.com",""),method=init.method!,body=init.body?JSON.parse(String(init.body)):null;
    expect(url.startsWith("https://api.circle.com/v1/w3s/")).toBe(true);calls.push({method,path,body});
    if(path==="/v1/w3s/users"&&method==="POST"){
      expect(created).toBe(false);created=true;userId=body.userId;afterPost?.();
      if(loseUser){loseUser=false;throw Error("lost "+apiKey);}
      return Response.json({data:{id:userId,status:"ENABLED",pinStatus:"UNSET"}},{status:201});
    }
    if(path.startsWith("/v1/w3s/users/")&&method==="GET"){
      return created?Response.json({data:{user:{id:userId,status:"ENABLED",pinStatus:complete?"ENABLED":"UNSET"}}}):
        new Response(null,{status:404});
    }
    if(path==="/v1/w3s/users/token"&&method==="POST"){
      expect(body).toEqual({userId});return Response.json({data:session});
    }
    expect(headers.get("X-User-Token")).toBe(session.userToken);
    if(path==="/v1/w3s/user/initialize"&&method==="POST"){
      expect(body.blockchains).toEqual([profile]);expect(body.accountType).toBe("EOA");
      if(initBody)expect(body).toEqual(initBody);else {initBody=body;refId=body.metadata[0].refId;}
      afterPost?.();if(loseInit){loseInit=false;throw Error("lost "+session.userToken);}
      return Response.json({data:{challengeId}},{status:201});
    }
    if(path.startsWith("/v1/w3s/wallets?")&&method==="GET")
      return Response.json({data:{wallets:complete?(duplicate?[wallet(),wallet()]:[wallet()]):[]}});
    if(path==="/v1/w3s/wallets/"+walletId&&method==="GET")return Response.json({data:{wallet:wallet()}});
    if(path==="/v1/w3s/user/challenges/"+challengeId&&method==="GET")
      return Response.json({data:{challenge:{id:challengeId,status:challengePending?"PENDING":"COMPLETE"}}});
    throw Error("unexpected path "+path);
  };
  const host:CircleHumanWalletHost<string>={resolve:s=>active&&(s===subject||s==="new-device")?
    {ownerId:owner,projectId:"project-1",providerAccountRef:account,sessionRef,setupApproved:approved}:null,
    apiKey:()=>apiKey,fetch};
  function open(){
    sql=new TestSql();sql.db.close();sql.db=new DatabaseSync(join(dir,"wallet.sqlite"));
    store=new CircleHumanWalletProvisioning(sql,fn=>sql.transaction(fn),host,profile);
  }
  function restart(){sql.db.close();open();}
  const posts=(path:string)=>calls.filter(c=>c.path===path&&c.method==="POST");
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),"circle-human-"));profile="EVM-TESTNET";userId=null;refId=null;initBody=undefined;
    created=false;complete=false;active=true;account="provider-app";sessionRef="session-1";approved=true;
    loseUser=false;loseInit=false;afterPost=undefined;mutateWallet={};duplicate=false;challengePending=true;walletAddress=address;calls.length=0;open();
  });
  afterEach(()=>{sql.db.close();rmSync(dir,{recursive:true,force:true});});
  it("reserves and reconciles the original EOA across restart and a clean authenticated session",async()=>{
    expect(store.status(subject)).toBeNull();
    expect(await store.start(subject)).toMatchObject({profile:"EVM-TESTNET",state:"awaiting_user",address:null,spendingAuthorized:false});
    expect(posts("/v1/w3s/users")).toHaveLength(1);expect(posts("/v1/w3s/user/initialize")).toHaveLength(1);
    restart();expect(await store.start(subject)).toEqual(store.status(subject));
    expect(await store.presentation(subject)).toEqual({challengeId,...session,cacheControl:"no-store"});
    complete=true;challengePending=false;
    const first=await store.reconcile(subject);
    expect(first).toMatchObject({state:"bound",address,spendingAuthorized:false});
    restart();sessionRef="fresh-device-session";
    expect(store.status("new-device")).toEqual(first);
    expect(await store.reconcile("new-device")).toEqual(first);
    const retained=JSON.stringify(sql.exec("SELECT * FROM circle_human_wallets_v1"));
    for(const secret of [apiKey,session.userToken,session.encryptionKey,sessionRef])expect(retained).not.toContain(secret);
    expect(posts("/v1/w3s/user/initialize")).toHaveLength(1);
  });
  it("serializes concurrent initial setup across two connections to the same durable store",async()=>{
    const second=new TestSql();second.db.close();second.db=new DatabaseSync(join(dir,"wallet.sqlite"));
    const other=new CircleHumanWalletProvisioning(second,fn=>second.transaction(fn),host,profile);
    let seen=0;let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
    const saved=host.fetch;
    host.fetch=async(url,init)=>{
      if(url.includes("/wallets?")&&init.method==="GET"){
        if(++seen===2)release();
        await gate;
      }
      return saved(url,init);
    };
    try{
      // First let the user create complete; hold initialization at the shared inventory gate.
      const first=store.start(subject);
      for(let i=0;seen===0&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,1));
      expect(seen).toBe(1);
      const results=await Promise.all([first,other.start(subject)]);
      expect(results.some(x=>x.state==="awaiting_user")).toBe(true);
      expect(posts("/v1/w3s/users")).toHaveLength(1);
      expect(posts("/v1/w3s/user/initialize")).toHaveLength(1);
      expect(other.status(subject)).toEqual(store.status(subject));
    }finally{release();host.fetch=saved;second.db.close();}
  });
  it("holds a lost user creation response and recovers only by the exact original GET",async()=>{
    loseUser=true;await expect(store.start(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_PROVIDER_OUTCOME_UNKNOWN");
    const original=posts("/v1/w3s/users")[0].body;
    restart();expect(store.status(subject)?.state).toBe("user_creation_held");
    await expect(store.start(subject)).resolves.toMatchObject({state:"awaiting_user"});
    expect(posts("/v1/w3s/users")).toHaveLength(1);
    expect(posts("/v1/w3s/users/token")[0].body).toEqual(original);
  });
  it("holds an ambiguous initialization and replays only its documented original key on explicit recovery",async()=>{
    loseInit=true;await expect(store.start(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_PROVIDER_OUTCOME_UNKNOWN");
    restart();expect(await store.start(subject)).toMatchObject({state:"initialization_held"});
    expect(posts("/v1/w3s/user/initialize")).toHaveLength(1);
    expect(await store.recoverOriginalChallenge(subject)).toMatchObject({state:"awaiting_user"});
    const attempts=posts("/v1/w3s/user/initialize");expect(attempts).toHaveLength(2);expect(attempts[0].body).toEqual(attempts[1].body);
  });
  it("recovers an already completed initialization after a lost challenge response without another POST",async()=>{
    loseInit=true;await expect(store.start(subject)).rejects.toThrow();
    complete=true;restart();
    expect(await store.reconcile(subject)).toMatchObject({state:"bound",address});
    expect(posts("/v1/w3s/user/initialize")).toHaveLength(1);
  });
  it("only returns a host-private enrollment after fresh provider verification, never cached authority",async()=>{
    await store.start(subject);
    await expect(store.verifyBoundEnrollment(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    complete=true;await store.reconcile(subject);restart();
    const enrollment=await store.verifyBoundEnrollment(subject);
    expect(enrollment).toMatchObject({ownerId:owner,projectId:"project-1",providerAccountRef:account,
      providerUserId:userId,walletId,walletSetId:setId,walletAddress:address,blockchain:"EVM-TESTNET",
      accountType:"EOA",enrollmentRef:expect.stringMatching(/^sha256:/),spendingAuthorized:false});
    expect(JSON.stringify(enrollment)).not.toContain(session.userToken);
    expect(store.status(subject)).not.toHaveProperty("providerUserId");
    expect(store.status(subject)).not.toHaveProperty("walletId");
    complete=false;
    await expect(store.reconcile(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
    await expect(store.verifyBoundEnrollment(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
    expect(store.status(subject)?.address).toBe(address); // last retained identity, not current authority
    complete=true;created=false;
    await expect(store.verifyBoundEnrollment(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
  });
  it("rejects enrollment disclosure after an authenticated account/session change during the exact wallet read",async()=>{
    await store.start(subject);complete=true;await store.reconcile(subject);
    const saved=host.fetch;
    host.fetch=async(url,init)=>{
      const result=await saved(url,init);
      if(url.endsWith("/wallets/"+walletId))sessionRef="switched-during-read";
      return result;
    };
    try{await expect(store.verifyBoundEnrollment(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED");}
    finally{host.fetch=saved;}
  });
  it("refuses a blank-rendering session reference in the resolved scope",async()=>{
    for(const blank of ["","   ","\u200b","\u2800","\u0085","\u0007","\uFFF9","\u{13430}"]){
      sessionRef=blank;
      await expect(store.start(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED");
    }
    expect(calls).toHaveLength(0);
    sessionRef="session-1";
    expect(store.status(subject)).toBeNull();
  });
  it("requires current owner, same provider namespace, and explicit setup approval",async()=>{
    approved=false;await expect(store.start(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED");
    expect(calls).toHaveLength(0);approved=true;
    await store.start(subject);expect(()=>store.status("unrelated")).toThrow();
    account="another-provider";await expect(store.start(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    expect(posts("/v1/w3s/users")).toHaveLength(1);
  });
  it("retains late authentic initialization receipt, not caller authority, across revocation",async()=>{
    loseInit=true;await expect(store.start(subject)).rejects.toThrow();
    afterPost=()=>{active=false;};
    await expect(store.recoverOriginalChallenge(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED");
    restart();expect(()=>store.status(subject)).toThrow();
    active=true;expect(store.status(subject)?.state).toBe("awaiting_user");
    expect(posts("/v1/w3s/user/initialize")).toHaveLength(2);
  });
  it("rejects malformed, substituted or ambiguous inventory and never replaces a bound wallet",async()=>{
    await store.start(subject);complete=true;
    for(const m of [{userId:"wrong"},{refId:"wrong"},{blockchain:"EVM"},{accountType:"SCA"},{custodyType:"DEVELOPER"},{state:"FROZEN"}]){
      mutateWallet=m;await expect(store.reconcile(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH");
      expect(store.status(subject)?.address).toBeNull();
    }
    mutateWallet={};duplicate=true;await expect(store.reconcile(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH");
    duplicate=false;await store.reconcile(subject);mutateWallet={address:"0x"+"63".repeat(20)};
    await expect(store.reconcile(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    expect(store.status(subject)?.address).toBe(address);
  });
  it("maps malformed or zero wallet addresses and throwing host callbacks to DomainError(409)",async()=>{
    await store.start(subject);complete=true;
    for(const badAddress of ["not-an-address","0x"+"00".repeat(20)]){
      mutateWallet={address:badAddress};
      await expect(store.reconcile(subject)).rejects.toThrow(
        expect.objectContaining({code:"CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH",status:409}),
      );
      expect(store.status(subject)?.address).toBeNull();
    }
    const throwingResolve=new CircleHumanWalletProvisioning(sql,fn=>sql.transaction(fn),{
      ...host,resolve:()=>{throw new Error("resolve-boom");},
    },profile);
    expect(()=>throwingResolve.status(subject)).toThrow(
      expect.objectContaining({code:"CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED",status:409}),
    );
    const throwingApiKey=new CircleHumanWalletProvisioning(sql,fn=>sql.transaction(fn),{
      ...host,apiKey:()=>{throw new Error("apikey-boom");},
    },profile);
    await expect(throwingApiKey.reconcile(subject)).rejects.toThrow(
      expect.objectContaining({code:"CIRCLE_HUMAN_WALLET_PROVIDER_REQUIRED",status:409}),
    );
  });
  it("does not disclose SDK credentials after session switch or completed challenge",async()=>{
    await store.start(subject);
    challengePending=false;await expect(store.presentation(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_CHALLENGE_NOT_PENDING");
    challengePending=true;
    const saved=host.fetch;host.fetch=async(url,init)=>{const result=await saved(url,init);if(url.includes("/user/challenges/"))sessionRef="switched";return result;};
    try{await expect(store.presentation(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED");}finally{host.fetch=saved;}
  });
  it("separates main and test profile reservations without falling back between them",async()=>{
    await store.start(subject);
    const main=new CircleHumanWalletProvisioning(sql,fn=>sql.transaction(fn),host,"EVM");
    expect(main.status(subject)).toBeNull();expect(store.status(subject)?.profile).toBe("EVM-TESTNET");
  });
  it("rejects a provider inventory read with unexpected redirects without persisting credentials",async()=>{
    await store.start(subject);complete=true;
    const saved=host.fetch;host.fetch=async(url,init)=>url.includes("/wallets?")?new Response(null,{status:307,headers:{Location:"https://other.invalid"}}):saved(url,init);
    try{await expect(store.reconcile(subject)).rejects.toThrow("CIRCLE_HUMAN_WALLET_PROVIDER_READ_UNAVAILABLE");}finally{host.fetch=saved;}
    expect(store.status(subject)?.address).toBeNull();
  });

  it("rejects duplicate JSON keys in the retained pin",async()=>{await store.start(subject);sql.db.prepare("UPDATE circle_human_wallets_v1 SET pin=replace(pin,'\"ownerId\":\"owner-1\"','\"ownerId\":\"owner-1\",\"ownerId\":\"owner-1\"')").run();expect(()=>store.status(subject)).toThrow("CIRCLE_HUMAN_WALLET_JOURNAL_CORRUPT");});describe("composed human enrollment, exact mandate and Circle buyer",()=>{
    const payer=new Wallet("0x"+"42".repeat(32));
    const signChallenge="c4d1da72-111e-4d52-bdbf-2e74a2d803d9";
    const gas={nonce:9007199254740000,gas_limit:"400000",max_fee_per_gas_wei:"1",max_priority_fee_per_gas_wei:"0"};
    const now=(quote.expires_at_seconds-300)*1000;
    let authoritySql:TestSql|undefined;
    let savedFetch:typeof host.fetch|undefined;
    async function compose(step:"approve"|"fund"="approve"){
      profile="EVM";walletAddress=terms.payer;restart();
      await store.start(subject);complete=true;await store.reconcile(subject);
      const enrolled=await store.verifyBoundEnrollment(subject);
      const atomic=<T>(fn:()=>T)=>sql.transaction(fn);
      const orders=new BullFundedOrderStore(sql,atomic,()=>now);
      orders.reserve(terms,{
        buyer:{role:"buyer",owner_id:owner,installation_id:terms.buyer_installation,
          wallet:terms.payer,order_digest:hash(terms),receipt_id:"buyer-approval"},
        seller:{role:"seller",owner_id:"seller-owner",installation_id:terms.seller_installation,
          wallet:terms.payee,order_digest:hash(terms),receipt_id:"seller-approval"},
      });
      const buyer=new BullBaseBuyerWalletJournal(sql,atomic,orders,()=>now);
      // Synthetic fixture plan reservation only. The composition uses the actual
      // independently retained mandate for every subsequent operation.
      const request=buyer.prepare(terms.order_id,step,gas,quote,"2000",{allows:()=>true});
      const originalScope:BaseBullSigningScope={grantId:"grant-1",ownerId:owner,installationId:terms.buyer_installation,
        hostId:"host-1",epoch:1,requestId:request.request_id,orderDigest:request.order_digest,wallet:terms.payer,
        enrollmentRef:enrolled.enrollmentRef,approvalRef:hash("explicit owner approval"),expiresAtMs:now+60000};
      let scope=originalScope;
      const authDb=new TestSql();authoritySql=authDb;
      const mandates=new BaseBullSigningMandates(authDb,fn=>authDb.transaction(fn),orders,{
        resolve:(s,g,r)=>s===subject&&g==="grant-1"&&r.request_id===request.request_id?scope:null,
        canRevoke:s=>s===subject,
      },()=>now,sql);
      mandates.retain(subject,"grant-1",request);
      let signPosts=0,afterWallet:undefined|(()=>void),afterSign:undefined|(()=>void);
      const transport=host.fetch;savedFetch=transport;
      host.fetch=async(url,init)=>{
        if(url.endsWith("/user/sign/transaction")){
          signPosts++;expect(init.method).toBe("POST");expect(JSON.parse(String(init.body))).toEqual({
            walletId,rawTransaction:request.unsigned_transaction});
          expect(new Headers(init.headers).get("X-User-Token")).toBe(session.userToken);
          afterSign?.();return Response.json({data:{challengeId:signChallenge}});
        }
        const result=await transport(url,init);
        if(url.endsWith("/wallets/"+walletId))afterWallet?.();
        return result;
      };
      const flow=new CircleHumanBullBuyer(sql,atomic,buyer,store,mandates,()=>now);
      return {flow,buyer,request,orders,mandates,signPosts:()=>signPosts,
        changeScope:(s:Partial<BaseBullSigningScope>)=>{scope={...originalScope,...s}},
        afterWallet:(fn:()=>void)=>{afterWallet=fn},afterSign:(fn:()=>void)=>{afterSign=fn}};
    }
    afterEach(()=>{if(savedFetch)host.fetch=savedFetch;savedFetch=undefined;authoritySql?.db.close();authoritySql=undefined;});
    it("composes the original enrollment and mandate through create, SDK presentation, result relay and buyer acceptance",async()=>{
      const f=await compose(),id=terms.order_id;
      expect(await f.flow.create(subject,id,"approve","grant-1")).toMatchObject({state:"awaiting_result"});
      expect(await f.flow.create(subject,id,"approve","grant-1")).toMatchObject({state:"awaiting_result"});
      expect(f.signPosts()).toBe(1);
      const presentation=await f.flow.presentation(subject,id,"approve","grant-1");
      expect(presentation).toEqual({requestId:f.request.request_id,challengeId:signChallenge,...session,cacheControl:"no-store"});
      expect(presentation).not.toHaveProperty("apiKey");
      const raw=await payer.signTransaction(Transaction.from(f.request.unsigned_transaction));
      const retained=await f.flow.retainResult(subject,id,"approve","grant-1",signChallenge,raw);
      expect(retained).toMatchObject({state:"retained",transactionHash:Transaction.from(raw).hash});
      expect(JSON.stringify(retained)).not.toContain(raw);
      const rpc=vi.fn();
      expect(await f.flow.accept(subject,id,"approve","grant-1",rpc)).toMatchObject({transactionHash:Transaction.from(raw).hash});
      expect(rpc).not.toHaveBeenCalled();expect(f.buyer.read(id,"approve")?.transaction_hash).toBe(Transaction.from(raw).hash);
      expect(f.orders.read(id)?.funding_tx).toBeNull();
    });
    it("rejects a missing/revoked grant before provider traffic and changed enrollment before a challenge",async()=>{
      const f=await compose(),id=terms.order_id,count=calls.length;
      await expect(f.flow.create(subject,id,"approve","other-grant")).rejects.toThrow("BULL_CIRCLE_COMPOSED_AUTHORITY_REQUIRED");
      expect(calls).toHaveLength(count);
      f.changeScope({enrollmentRef:hash("substituted enrollment")});
      await expect(f.flow.create(subject,id,"approve","grant-1")).rejects.toThrow();
      expect(f.signPosts()).toBe(0);
      f.mandates.revoke(subject,"grant-1");
      await expect(f.flow.create(subject,id,"approve","grant-1")).rejects.toThrow();
      expect(f.signPosts()).toBe(0);
    });
    it("denies provider dispatch when the original grant is revoked during inventory reads",async()=>{
      const f=await compose(),id=terms.order_id;
      f.afterWallet(()=>f.mandates.revoke(subject,"grant-1"));
      await expect(f.flow.create(subject,id,"approve","grant-1")).rejects.toThrow();
      expect(f.signPosts()).toBe(0);
      expect(f.buyer.read(id,"approve")?.transaction_hash).toBeNull();
    });
    it("retains an authenticated delayed challenge ID after revocation but denies presentation",async()=>{
      const f=await compose(),id=terms.order_id;
      f.afterSign(()=>f.mandates.revoke(subject,"grant-1"));
      await expect(f.flow.create(subject,id,"approve","grant-1")).rejects.toThrow();
      const row=sql.db.prepare("SELECT challenge_id,claimed FROM bull_circle_buyer_challenges_v1 WHERE request_id=?").get(f.request.request_id);
      expect(row).toMatchObject({challenge_id:signChallenge,claimed:1});
      await expect(f.flow.presentation(subject,id,"approve","grant-1")).rejects.toThrow();
      expect(f.signPosts()).toBe(1);
    });
    it("does not retain funding when provider identity changes during allowance lookup",async()=>{
      const f=await compose("fund"),id=terms.order_id;
      await f.flow.create(subject,id,"fund","grant-1");
      const raw=await payer.signTransaction(Transaction.from(f.request.unsigned_transaction));
      await f.flow.retainResult(subject,id,"fund","grant-1",signChallenge,raw);
      const rpc=async(method:string)=>{
        if(method==="eth_chainId")return "0x2105";
        if(method==="eth_call"){mutateWallet={state:"FROZEN"};return "0x"+BigInt(terms.amount_micro).toString(16).padStart(64,"0");}
        throw Error("unexpected RPC");
      };
      await expect(f.flow.accept(subject,id,"fund","grant-1",rpc)).rejects.toThrow();
      expect(f.orders.read(id)?.funding_tx).toBeNull();
      expect(f.buyer.read(id,"fund")?.transaction_hash).toBeNull();
    });
    it("rejects non-callable or throwing RPC in accept() with typed DomainError without leaking raw errors",async()=>{
      const f=await compose("fund"),id=terms.order_id;
      await f.flow.create(subject,id,"fund","grant-1");
      const raw=await payer.signTransaction(Transaction.from(f.request.unsigned_transaction));
      await f.flow.retainResult(subject,id,"fund","grant-1",signChallenge,raw);

      const callsBefore=calls.length;
      await expect(
        f.flow.accept(subject,id,"fund","grant-1",null as unknown as (m:string,p:readonly unknown[])=>Promise<unknown>),
      ).rejects.toMatchObject({code:"BULL_CIRCLE_UNEXPECTED_RPC",status:409});
      expect(calls).toHaveLength(callsBefore);

      await expect(
        f.flow.accept(subject,id,"fund","grant-1",async()=>{throw new Error("rpc offline");}),
      ).rejects.toMatchObject({code:"BULL_CIRCLE_UNEXPECTED_RPC",status:409});
      expect(f.buyer.read(id,"fund")?.transaction_hash).toBeNull();
    });
  });
});
