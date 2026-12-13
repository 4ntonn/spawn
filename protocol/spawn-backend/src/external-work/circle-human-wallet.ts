import { z } from "zod";
import { assert,DomainError,hash,rows,type SqlLike } from "../common";
import {idSchema} from "./contracts";
import {circleUserJson,credential,object,type ObjectValue,type CircleUserHttpHost} from "./circle-user-http";

const profileSchema=z.enum(["EVM-TESTNET","EVM"]);
export type CircleHumanProfile=z.infer<typeof profileSchema>;
const uuid=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const v4=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const address=z.string().regex(/^0x[0-9a-f]{40}$/).refine(v=>!/^0x0{40}$/.test(v));
const digest=z.string().regex(/^sha256:[0-9a-f]{64}$/);
// The session reference names the authenticated session the scope was
// resolved for: a value of only blank rendering (zero-width, Braille
// blank, NEL, control or format controls) passes min(1) while naming
// no session, unlike the strict id rules beside it.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115F\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText=(value:string)=>value.replace(BLANK_RENDERING,"").trim().length>0;
const scopeSchema=z.object({ownerId:idSchema,projectId:idSchema,providerAccountRef:idSchema,
  sessionRef:z.string().min(1).max(256).refine(hasVisibleText,"Must contain visible text"),
  setupApproved:z.boolean()}).strict();
export type CircleHumanScope=z.infer<typeof scopeSchema>;
type Action="status"|"setup"|"present"|"reconcile";
export interface CircleHumanWalletHost<Subject> extends CircleUserHttpHost {
  /** Current canonical SPAWN account/session from the authenticated server,
   * never email, userId or wallet supplied by the browser. setupApproved
   * means explicit consent for this exact profile's user-controlled setup. */
  resolve(subject:Subject,action:Action,profile:CircleHumanProfile):CircleHumanScope|null;
  /** A trusted immutable provider namespace, not a caller-selected API key.
   * No implicit retries or redirects in the transport. */
  apiKey(scope:Readonly<CircleHumanScope>,profile:CircleHumanProfile):string|null;
}
const pinSchema=z.object({ownerId:idSchema,projectId:idSchema,providerAccountRef:idSchema,
  profile:profileSchema,userId:v4,requestId:v4,metadataRef:v4}).strict();
type Pin=z.infer<typeof pinSchema>;
const rowSchema=z.object({owner_id:idSchema,profile:profileSchema,user_id:v4,request_id:v4,
  pin:z.string(),pin_digest:digest,user_claimed:z.union([z.literal(0),z.literal(1)]),
  user_ready:z.union([z.literal(0),z.literal(1)]),init_claimed:z.union([z.literal(0),z.literal(1)]),
  challenge_id:uuid.nullable(),wallet_id:uuid.nullable(),wallet_set_id:uuid.nullable(),
  wallet_address:address.nullable(),wallet_evidence:digest.nullable()}).strict();
type Row=z.infer<typeof rowSchema>;
type Saved={row:Row;pin:Pin};
type Context={scope:CircleHumanScope;saved:Saved;apiKey:string};
type Session={userToken:string;encryptionKey:string};
function check(ok:unknown,code="CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED"):asserts ok {assert(ok,code,409);}
function data(v:ObjectValue|null){return object(v?.data);}
function walletShape(v:unknown,pin:Pin){
  const w=object(v);
  check(w&&uuid.safeParse(w.id).success&&uuid.safeParse(w.walletSetId).success&&w.userId===pin.userId&&
    w.refId===pin.metadataRef&&w.blockchain===pin.profile&&w.accountType==="EOA"&&
    w.custodyType==="ENDUSER"&&w.state==="LIVE"&&typeof w.address==="string","CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH");
  const parsedAddress=address.safeParse(w.address.toLowerCase());
  check(parsedAddress.success,"CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH");
  return {walletId:w.id as string,walletSetId:w.walletSetId as string,address:parsedAddress.data};
}

/** Initial human PIN-backed EOA only. One shared host-owned durable store,
 * separate EVM test/main profiles. No spending grant, custody transfer, signer,
 * transaction, browser route, or agent enrollment. Never log or persist session
 * credentials, provider response bodies, PINs or SDK results. */
export class CircleHumanWalletProvisioning<Subject> {
  private profile:CircleHumanProfile;
  constructor(private sql:SqlLike,private atomic:<T>(fn:()=>T)=>T,
    private host:CircleHumanWalletHost<Subject>,profile:CircleHumanProfile="EVM-TESTNET"){
    this.profile=profileSchema.parse(profile);
    sql.exec("CREATE TABLE IF NOT EXISTS circle_human_wallets_v1 (owner_id TEXT NOT NULL,profile TEXT NOT NULL,user_id TEXT UNIQUE NOT NULL,request_id TEXT UNIQUE NOT NULL,pin TEXT NOT NULL,pin_digest TEXT NOT NULL,user_claimed INTEGER NOT NULL DEFAULT 0,user_ready INTEGER NOT NULL DEFAULT 0,init_claimed INTEGER NOT NULL DEFAULT 0,challenge_id TEXT UNIQUE,wallet_id TEXT UNIQUE,wallet_set_id TEXT,wallet_address TEXT,wallet_evidence TEXT,PRIMARY KEY(owner_id,profile),UNIQUE(profile,wallet_address))");
  }
  private scope(subject:Subject,action:Action){
    let raw:CircleHumanScope|null;
    try{raw=this.host.resolve(subject,action,this.profile);}
    catch{throw new DomainError("CIRCLE_HUMAN_WALLET_AUTHORITY_REQUIRED",409);}
    const parsed=scopeSchema.safeParse(raw);
    check(parsed.success);
    check((action!=="setup"&&action!=="present")||parsed.data.setupApproved);
    return parsed.data;
  }
  private read(ownerId:string):Saved|null {
    const raw=rows<Row>(this.sql,"SELECT * FROM circle_human_wallets_v1 WHERE owner_id=? AND profile=?",ownerId,this.profile)[0];
    if(!raw)return null;
    try{
      const row=rowSchema.parse(raw),pin=pinSchema.parse(JSON.parse(row.pin));if(JSON.stringify(pin)!==row.pin)throw Error();
      const hasWallet=row.wallet_id!==null;
      if(hash(pin)!==row.pin_digest||pin.ownerId!==ownerId||pin.profile!==this.profile||
        row.owner_id!==ownerId||row.profile!==this.profile||pin.userId!==row.user_id||pin.requestId!==row.request_id||
        (row.user_ready===1&&row.user_claimed!==1)||(row.init_claimed===1&&row.user_ready!==1)||
        (row.challenge_id!==null&&row.init_claimed!==1)||
        [row.wallet_set_id,row.wallet_address,row.wallet_evidence].some(x=>(x!==null)!==hasWallet)||
        (hasWallet&&(row.init_claimed!==1||row.wallet_evidence!==hash({pinDigest:row.pin_digest,
          walletId:row.wallet_id,walletSetId:row.wallet_set_id,address:row.wallet_address}))))throw Error();
      return {row,pin};
    }catch{throw new DomainError("CIRCLE_HUMAN_WALLET_JOURNAL_CORRUPT",500);}
  }
  private matching(scope:CircleHumanScope,saved:Saved){
    check(saved.pin.ownerId===scope.ownerId&&saved.pin.projectId===scope.projectId&&
      saved.pin.providerAccountRef===scope.providerAccountRef,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
  }
  private reserve(subject:Subject){
    const scope=this.scope(subject,"setup");
    return this.atomic(()=>{
      const current=this.scope(subject,"setup");check(hash(current)===hash(scope));
      let saved=this.read(scope.ownerId);
      if(!saved){
        const pin:Pin={ownerId:scope.ownerId,projectId:scope.projectId,providerAccountRef:scope.providerAccountRef,
          profile:this.profile,userId:crypto.randomUUID(),requestId:crypto.randomUUID(),metadataRef:crypto.randomUUID()};
        this.sql.exec("INSERT INTO circle_human_wallets_v1(owner_id,profile,user_id,request_id,pin,pin_digest) VALUES(?,?,?,?,?,?)",
          pin.ownerId,pin.profile,pin.userId,pin.requestId,JSON.stringify(pin),hash(pin));
        saved=this.read(scope.ownerId)!;
      }
      this.matching(scope,saved);return this.summary(saved);
    });
  }
  private context(subject:Subject,action:Action):Context {
    const scope=this.scope(subject,action),saved=this.read(scope.ownerId);
    check(saved,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");this.matching(scope,saved);
    let apiKey:string|null;
    try{apiKey=this.host.apiKey(Object.freeze({...scope}),this.profile);}
    catch{throw new DomainError("CIRCLE_HUMAN_WALLET_PROVIDER_REQUIRED",409);}
    check(credential(apiKey),"CIRCLE_HUMAN_WALLET_PROVIDER_REQUIRED");
    const context={scope,saved,apiKey};
    this.fresh(subject,action,context);
    return context;
  }
  private fresh(subject:Subject,action:Action,ctx:Context){
    const scope=this.scope(subject,action),saved=this.read(ctx.scope.ownerId);
    check(hash(scope)===hash(ctx.scope)&&saved&&saved.row.pin_digest===ctx.saved.row.pin_digest);
    this.matching(scope,saved);return saved;
  }
  private summary(saved:Saved){
    const r=saved.row;
    return {profile:this.profile,accountType:"EOA" as const,custody:"user_controlled" as const,
      state:r.wallet_id?"bound" as const:r.challenge_id?"awaiting_user" as const:r.init_claimed?"initialization_held" as const:
        r.user_ready?"user_ready" as const:r.user_claimed?"user_creation_held" as const:"reserved" as const,
      address:r.wallet_address,spendingAuthorized:false as const};
  }
  /** Last retained receiving identity only; never current provider authority. */
  status(subject:Subject){
    const scope=this.scope(subject,"status"),saved=this.read(scope.ownerId);
    if(!saved)return null;
    this.matching(scope,saved);return this.summary(saved);
  }
  private call(ctx:Context,method:"GET"|"POST",path:string,body?:unknown,userToken?:string,notFound=false){
    return circleUserJson(this.host,{apiKey:ctx.apiKey,userToken},path,method,crypto.randomUUID(),
      method==="POST"?"CIRCLE_HUMAN_WALLET_PROVIDER_OUTCOME_UNKNOWN":"CIRCLE_HUMAN_WALLET_PROVIDER_READ_UNAVAILABLE",
      body===undefined?undefined:JSON.stringify(body),notFound);
  }
  private async user(ctx:Context){
    const r=await this.call(ctx,"GET","/v1/w3s/users/"+ctx.saved.pin.userId,undefined,undefined,true);
    if(r===null)return null;
    const u=object(data(r)?.user);
    check(u&&u.id===ctx.saved.pin.userId&&u.status==="ENABLED"&&
      (u.pinStatus==="UNSET"||u.pinStatus==="ENABLED"),"CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
    return u;
  }
  private async token(ctx:Context):Promise<Session>{
    const r=data(await this.call(ctx,"POST","/v1/w3s/users/token",{userId:ctx.saved.pin.userId}));
    check(r&&credential(r.userToken)&&credential(r.encryptionKey),"CIRCLE_HUMAN_WALLET_PROVIDER_SESSION_INVALID");
    return {userToken:r.userToken,encryptionKey:r.encryptionKey};
  }
  private async inventory(ctx:Context,session:Session){
    // Ask for two; multiple matches or any unrelated wallet is ambiguous.
    // The provider's documented pageSize is respected; no arbitrary address
    // supplied by a callback is ever accepted.
    const r=data(await this.call(ctx,"GET","/v1/w3s/wallets?blockchain="+this.profile+"&pageSize=2",undefined,session.userToken));
    check(Array.isArray(r?.wallets)&&r.wallets.length<=1,"CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH");
    return r.wallets;
  }
  private receipt(ctx:Context,kind:"user"|"challenge",value:string){
    // Authenticated response to the pinned request is recorded even if the
    // caller is revoked meanwhile. No credentials/authority are returned here.
    this.atomic(()=>{
      const saved=this.read(ctx.scope.ownerId);
      check(saved&&saved.row.pin_digest===ctx.saved.row.pin_digest);
      if(kind==="user"){
        check(saved.row.user_claimed===1&&value===saved.pin.userId,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
        this.sql.exec("UPDATE circle_human_wallets_v1 SET user_ready=1 WHERE owner_id=? AND profile=?",saved.pin.ownerId,this.profile);
      }else{
        check(saved.row.init_claimed===1&&uuid.safeParse(value).success&&
          (!saved.row.challenge_id||saved.row.challenge_id===value),"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
        check(!rows(this.sql,"SELECT 1 FROM circle_human_wallets_v1 WHERE challenge_id=? AND request_id<>?",value,saved.pin.requestId).length,
          "CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
        this.sql.exec("UPDATE circle_human_wallets_v1 SET challenge_id=? WHERE owner_id=? AND profile=?",value,saved.pin.ownerId,this.profile);
      }
    });
  }
  private async ensureUser(subject:Subject,ctx:Context){
    const observed=await this.user(ctx);
    const before=this.fresh(subject,"setup",ctx);
    if(observed){
      check(before.row.user_claimed===1,"CIRCLE_HUMAN_WALLET_UNEXPECTED_USER");
      this.receipt(ctx,"user",ctx.saved.pin.userId);
      return true;
    }
    if(before.row.user_claimed)return false; // ambiguous create; GET only, never invent a new user.
    const claimed=this.atomic(()=>{
      const saved=this.fresh(subject,"setup",ctx);
      if(saved.row.user_claimed)return false;
      this.sql.exec("UPDATE circle_human_wallets_v1 SET user_claimed=1 WHERE owner_id=? AND profile=?",saved.pin.ownerId,this.profile);
      return true;
    });
    if(!claimed)return false;
    const response=data(await this.call(ctx,"POST","/v1/w3s/users",{userId:ctx.saved.pin.userId}));
    check(response?.id===ctx.saved.pin.userId&&response.status==="ENABLED","CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
    this.receipt(ctx,"user",ctx.saved.pin.userId);
    this.fresh(subject,"setup",ctx);return true;
  }
  /** Explicit user-approved setup. Never runs on sign-in automatically.
   * The second entry point replays only the documented original
   * initialization idempotency key after an ambiguous response. */
  start(subject:Subject){return this.advance(subject,false);}
  recoverOriginalChallenge(subject:Subject){return this.advance(subject,true);}
  private async advance(subject:Subject,recover:boolean){
    if(!recover)this.reserve(subject);
    const ctx=this.context(subject,"setup");
    const row=ctx.saved.row;
    if(row.wallet_id||row.challenge_id)return this.summary(ctx.saved);
    if(recover)check(row.init_claimed===1,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    if(!row.user_ready&&!await this.ensureUser(subject,ctx))return this.summary(this.fresh(subject,"setup",ctx));
    let saved=this.fresh(subject,"setup",ctx);
    if(saved.row.wallet_id||saved.row.challenge_id)return this.summary(saved);
    if(saved.row.init_claimed&&!recover)return this.summary(saved);
    const user=await this.user(ctx);
    this.fresh(subject,"setup",ctx);
    check(user,"CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
    const session=await this.token(ctx);
    this.fresh(subject,"setup",ctx);
    const inventory=await this.inventory(ctx,session);
    saved=this.fresh(subject,"setup",ctx);
    if(saved.row.wallet_id||saved.row.challenge_id)return this.summary(saved);
    if(user.pinStatus!=="UNSET"||inventory.length)return this.summary(saved); // read-only reconciliation only.
    const won=this.atomic(()=>{
      const latest=this.fresh(subject,"setup",ctx);
      if(latest.row.wallet_id||latest.row.challenge_id)return false;
      if(latest.row.init_claimed)return recover;
      if(recover)return false;
      this.sql.exec("UPDATE circle_human_wallets_v1 SET init_claimed=1 WHERE owner_id=? AND profile=?",latest.pin.ownerId,this.profile);
      return true;
    });
    if(!won)return this.summary(this.fresh(subject,"setup",ctx));
    const result=data(await this.call(ctx,"POST","/v1/w3s/user/initialize",{
      idempotencyKey:ctx.saved.pin.requestId,accountType:"EOA",blockchains:[this.profile],
      metadata:[{name:"SPAWN",refId:ctx.saved.pin.metadataRef}],
    },session.userToken));
    check(uuid.safeParse(result?.challengeId).success,"CIRCLE_HUMAN_WALLET_PROVIDER_OUTCOME_UNKNOWN");
    this.receipt(ctx,"challenge",result!.challengeId as string);
    return this.summary(this.fresh(subject,"setup",ctx));
  }
  /** Only this explicit authenticated SDK presentation returns ephemeral
   * credentials; caller MUST use no-store and never log/persist them.
   * Reopen the original challenge, never initialize another. */
  async presentation(subject:Subject){
    const ctx=this.context(subject,"present"),row=ctx.saved.row;
    check(row.challenge_id&&!row.wallet_id,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    const session=await this.token(ctx);
    this.fresh(subject,"present",ctx);
    const c=object(data(await this.call(ctx,"GET","/v1/w3s/user/challenges/"+row.challenge_id,undefined,session.userToken))?.challenge);
    const latest=this.fresh(subject,"present",ctx);
    check(c?.id===row.challenge_id&&c.status==="PENDING"&&!c.errorCode&&latest.row.challenge_id===row.challenge_id&&
      !latest.row.wallet_id,"CIRCLE_HUMAN_WALLET_CHALLENGE_NOT_PENDING");
    return {challengeId:row.challenge_id,...session,cacheControl:"no-store" as const};
  }
  /** Callback is only a hint: no callback body, wallet ID, address, signature
   * or provider token is accepted. Read current provider inventory ourselves. */
  async reconcile(subject:Subject){
    const ctx=this.context(subject,"reconcile");
    return this.summary((await this.reconcileOriginal(subject,ctx)).saved);
  }
  private async reconcileOriginal(subject:Subject,ctx:Context,existingSession?:Session):Promise<{saved:Saved;session:Session|null}>{
    check(ctx.saved.row.init_claimed===1,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    const user=await this.user(ctx);
    const afterUser=this.fresh(subject,"reconcile",ctx);
    check(user,"CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
    if(user.pinStatus!=="ENABLED"){
      check(!afterUser.row.wallet_id,"CIRCLE_HUMAN_WALLET_PROVIDER_USER_MISMATCH");
      return {saved:afterUser,session:null};
    }
    const session=existingSession??await this.token(ctx);
    this.fresh(subject,"reconcile",ctx);
    const inventory=await this.inventory(ctx,session);
    const latest=this.fresh(subject,"reconcile",ctx);
    if(!inventory.length){
      check(!latest.row.wallet_id,"CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH");
      return {saved:latest,session};
    }
    const wallet=walletShape(inventory[0],latest.pin);
    const exact=walletShape(data(await this.call(ctx,"GET","/v1/w3s/wallets/"+wallet.walletId,undefined,session.userToken))?.wallet,latest.pin);
    check(hash(exact)===hash(wallet),"CIRCLE_HUMAN_WALLET_INVENTORY_MISMATCH");
    const saved= this.atomic(()=>{
      const saved=this.fresh(subject,"reconcile",ctx);
      if(saved.row.wallet_id){
        check(saved.row.wallet_id===wallet.walletId&&saved.row.wallet_set_id===wallet.walletSetId&&
          saved.row.wallet_address===wallet.address,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
        return saved;
      }
      check(!rows(this.sql,"SELECT 1 FROM circle_human_wallets_v1 WHERE (wallet_id=? OR (profile=? AND wallet_address=?)) AND request_id<>?",
        wallet.walletId,this.profile,wallet.address,saved.pin.requestId).length,"CIRCLE_HUMAN_WALLET_ALREADY_ASSIGNED");
      const evidence=hash({pinDigest:saved.row.pin_digest,...wallet});
      this.sql.exec("UPDATE circle_human_wallets_v1 SET wallet_id=?,wallet_set_id=?,wallet_address=?,wallet_evidence=? WHERE owner_id=? AND profile=?",
        wallet.walletId,wallet.walletSetId,wallet.address,evidence,saved.pin.ownerId,this.profile);
      return this.read(saved.pin.ownerId)!;
    });
    return {saved,session};
  }
  /** Host-private enrollment readback for a separately authorized signer.
   * Requires a previously bound wallet, freshly authenticated provider
   * inventory, exact owner/session/provider namespace and retained identity.
   * Never expose as a browser response or use as a financial mandate. */
  async verifyBoundEnrollment(subject:Subject){
    return (await this.boundSession(subject)).enrollment;
  }
  private async boundSession(subject:Subject){
    const ctx=this.context(subject,"reconcile");
    check(ctx.saved.row.wallet_id,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    const verified=await this.reconcileOriginal(subject,ctx);
    const latest=this.fresh(subject,"reconcile",ctx);
    check(verified.session&&hash(verified.saved)===hash(latest)&&latest.row.wallet_id&&latest.row.wallet_set_id&&
      latest.row.wallet_address&&latest.row.wallet_evidence,"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    const enrollment=Object.freeze({
      ownerId:latest.pin.ownerId,projectId:latest.pin.projectId,providerAccountRef:latest.pin.providerAccountRef,
      providerUserId:latest.pin.userId,walletId:latest.row.wallet_id,walletSetId:latest.row.wallet_set_id,
      walletAddress:latest.row.wallet_address,blockchain:latest.pin.profile,accountType:"EOA" as const,
      enrollmentRef:latest.row.wallet_evidence,spendingAuthorized:false as const,
    });
    return {ctx,saved:latest,enrollment,session:verified.session};
  }
  /** Host-private operation over the same verified provider session. Never
   * cache its authority or expose this interface as a browser route. */
  async withVerifiedBoundSession<T>(subject:Subject,operation:(session:{
    enrollment:Awaited<ReturnType<CircleHumanWalletProvisioning<Subject>["verifyBoundEnrollment"]>>;
    credentials:Readonly<Session & {apiKey:string}>;
    assertCurrent:()=>void; refresh:()=>Promise<void>; fetch:CircleUserHttpHost["fetch"];
  })=>Promise<T>):Promise<T>{
    check(this.profile==="EVM","CIRCLE_HUMAN_WALLET_MAINNET_REQUIRED");
    const bound=await this.boundSession(subject);
    let active=true;
    const assertCurrent=()=>{
      check(active,"CIRCLE_HUMAN_WALLET_SESSION_CLOSED");
      const latest=this.fresh(subject,"reconcile",bound.ctx);
      check(hash(latest)===hash(bound.saved),"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    };
    const refresh=async()=>{
      assertCurrent();
      const result=await this.reconcileOriginal(subject,bound.ctx,bound.session);
      assertCurrent();
      check(result.session&&hash(result.saved)===hash(bound.saved),"CIRCLE_HUMAN_WALLET_ORIGINAL_REQUIRED");
    };
    try{
      assertCurrent();
      const result=await operation({enrollment:bound.enrollment,
        credentials:Object.freeze({...bound.session,apiKey:bound.ctx.apiKey}),assertCurrent,refresh,
        fetch:(url,init)=>{assertCurrent();return this.host.fetch(url,init);}});
      assertCurrent();
      return result;
    }finally{active=false;}
  }
}
