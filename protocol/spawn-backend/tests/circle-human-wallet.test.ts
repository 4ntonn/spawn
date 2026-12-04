import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {CircleHumanWalletProvisioning,type CircleHumanWalletHost,type CircleHumanProfile} from "../src/external-work/circle-human-wallet";
import {TestSql} from "./sql";
const walletId="c4d1da72-111e-4d52-bdbf-2e74a2d803d5",setId="c4d1da72-111e-4d52-bdbf-2e74a2d803d6",challengeId="c4d1da72-111e-4d52-bdbf-2e74a2d803d7";
const address="0x"+"42".repeat(20),owner="owner-1",subject="session-1",apiKey="fixture-api-key";
const session={userToken:"fixture-user-token",encryptionKey:"fixture-encryption-key"};
describe("human Circle original user and wallet provisioning",()=>{
  let dir:string,sql:TestSql,store:CircleHumanWalletProvisioning<string>,profile:CircleHumanProfile;
  let userId:string|null,refId:string|null,initBody:unknown,created:boolean,complete:boolean,active:boolean,
    account:string,sessionRef:string,approved:boolean,loseUser:boolean,loseInit:boolean,afterPost:(()=>void)|undefined,
    mutateWallet:Record<string,unknown>,duplicate:boolean,challengePending:boolean;
  const calls:{method:string;path:string;body:unknown}[]=[];
  const wallet=()=>({id:walletId,walletSetId:setId,address,blockchain:profile,userId,refId,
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
    loseUser=false;loseInit=false;afterPost=undefined;mutateWallet={};duplicate=false;challengePending=true;calls.length=0;open();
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
});
