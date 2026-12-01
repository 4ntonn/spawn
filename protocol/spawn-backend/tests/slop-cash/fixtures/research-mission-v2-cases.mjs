import { createHash } from "node:crypto";
import { canonicalJson } from "../../../src/core/research-exchange.mjs";
import { createDeltaMissionDriver, DELTA_MISSION_PROTOCOL } from "../../../src/slop-cash/research-mission-v2.mjs";
const sha = value => "sha256:"+createHash("sha256").update(typeof value==="string"?value:canonicalJson(value),"utf8").digest("hex");
export function missionCases(sha=hashForNode) {
  const check=(v,m="assertion")=>{if(!v)throw Error(m)};
  const eq=(a,b)=>check(sha(a)===sha(b),"expected "+JSON.stringify(b)+" got "+JSON.stringify(a));
  const rejects=async(fn,code)=>{let caught;try{await fn()}catch(e){caught=e.message}eq(caught,code)};
  const roles=["derivation","counterexample","synthesis","formalization","independent_review"];
  function fixture() {
    const H=label=>sha(label);
    const plan={
      version:DELTA_MISSION_PROTOCOL,owner_id:"owner",project_id:"project",room_id:"room",room_revision:7,
      mission_id:"mission",mission_revision:2,work_id:"work",work_revision:3,work_sha256:H("work"),
      mission_sha256:H("mission"),baseline_mission_sha256:H("mission"),baseline_sha256:H("baseline"),
      target_sha256:H("target"),source_binding_sha256:H("binding"),mandate_sha256:H("mandate"),
      knowledge_release_sha256:H("knowledge"),baseline_complete:true,cancelled:false,
      actors:Object.fromEntries(roles.map((role,i)=>[role,{
        owner_id:i===4?"review_owner":"owner",project_id:i===4?"review_project":"project",
        room_id:i===4?"review_room":"room",room_revision:7,installation_id:"install_"+role,bot_id:"bot_"+role,
        controlling_principal:i===4?"independent":"author_"+i,grant_epoch:2,delivery_ms:180000,
        grant_sha256:H("grant"+role),capability_sha256:H("capability"+role),
      }])),
      checker:{repository:"example/math",repository_id:"repo",base:"a".repeat(40),claim_strength:"conditional",
        policy_sha256:H("policy"),toolchain_sha256:H("toolchain"),image_sha256:H("image"),
        dependency_policy_sha256:H("dependencies policy"),statement_sha256:H("statement"),imports_sha256:H("imports"),
        axiom_policy_sha256:H("axioms"),validate_resource_policy_sha256:H("normal resource policy"),validate_axioms_resource_policy_sha256:H("axiom resource policy")},
    };
    const candidate={repository:"example/math",repository_id:"repo",base:"a".repeat(40),head:"b".repeat(40),tree:"c".repeat(40),
      source_receipt_sha256:H("source receipt"),files_sha256:H("files"),statement_sha256:H("statement"),
      imports_sha256:H("imports"),attribution_sha256:H("authors"),axiom_policy_sha256:H("axioms"),
      claim_strength:"conditional",claim_kind:"negative"};
    const state={intents:new Map(),originals:new Map(),creates:[],reads:[],ready:new Set(),revoked:false,
      loseAck:null,brief:"approved brief",change:null,unknown:null,roleProfiles:roles.map(role=>({role}))};
    const select=(req)=>{
      const v={release_sha256:H(req.stage+" release"),artifact_sha256:H(req.stage+" artifact"),
        native_receipt_sha256:H(req.stage+" receipt"),outcome:"result"};
      if(req.actor)Object.assign(v,{controlling_principal:req.actor.controlling_principal,installation_id:req.actor.installation_id,grant_epoch:req.actor.grant_epoch});
      if(req.stage==="formalization")v.candidate=structuredClone(candidate);
      if(req.stage==="validate"||req.stage==="validate_axioms") {
        v.validation={...req.validation,candidate_bytes_verified:true,manifest_sha256:H(req.stage+" manifest"),
          runner_receipt_sha256:v.native_receipt_sha256,output_sha256:v.artifact_sha256,log_sha256:H(req.stage+" log"),
          termination_sha256:H(req.stage+" termination"),measured_resources_sha256:H(req.stage+" resources"),
          settlement_sha256:H(req.stage+" settlement"),checker_evidence_sha256:H(req.stage+" checker"),
          job_id:req.stage+"_job",runtime_id:req.stage+"_runtime",late_result:false,cancelled:false,
          original_settled:true,process_tree_empty:true,exit_code:0,reason:"completed",
          audit_complete:true,admissions_added:0,axioms:["propext"]};
      }
      if(req.stage==="independent_review")v.review={candidate_sha256:req.validation.candidate_sha256,
        validation_pair_sha256:req.validation.validation_pair_sha256,target_sha256:req.target_sha256,
        attribution_sha256:req.candidate.attribution_sha256,claim_strength:req.candidate.claim_strength,
        claim_kind:req.candidate.claim_kind,verdict:"approve"};
      state.change?.(req,v);
      return v;
    };
    const port={
      hash:sha,readPlan:async()=>structuredClone(plan),resolveRoleBrief:async()=>H(state.brief),
      resolveValidationBinding:async(_,req)=>({dependency_sha256:H(req.stage+" bundle"),resource_profile_sha256:H(req.stage+" profile"),qualification_sha256:H(req.stage+" qualification"),output_schema_sha256:H("checker output schema")}),
      assertCurrent:async(_,req,action)=>{if(state.revoked&&action==="fresh")throw Error("DELTA_V2_REVOKED")},
      retainIntent:async(_,req)=>{const old=state.intents.get(req.original_key);if(old)eq(old,sha(req));else state.intents.set(req.original_key,sha(req));return sha(req)},
      readOriginal:async(_,req)=>{
        state.reads.push(req.stage);
        const previous=state.originals.get(req.original_key);
        if(!previous)return {state:"absent"};
        if(state.unknown===req.stage)return {...previous,state:"unknown"};
        if(previous.state==="active"&&state.ready.has(req.stage)){
          previous.state="selected";previous.selection=select(req);
        }
        return structuredClone(previous);
      },
      ensureOriginal:async(_,req)=>{
        check(state.intents.get(req.original_key)===sha(req),"missing retained intent");
        check(!state.revoked,"revoked");
        if(!state.originals.has(req.original_key)){
          const original={original_key:req.original_key,request_sha256:sha(req),native_id:"native_"+req.stage,state:"active"};
          if(state.ready.has(req.stage)){original.state="selected";original.selection=select(req)}
          state.originals.set(req.original_key,original);state.creates.push(structuredClone(req));
        }
        if(state.loseAck===req.stage){state.loseAck=null;throw Error("DELTA_V2_ACK_LOST")}
        return structuredClone(state.originals.get(req.original_key));
      },
    };
    const driver=()=>createDeltaMissionDriver({port,roleProfiles:()=>state.roleProfiles});
    const advance=()=>driver().advance("signed_session","mission");
    const all=()=>["derivation","counterexample","synthesis","formalization","validate","validate_axioms","independent_review"].forEach(s=>state.ready.add(s));
    return {plan,candidate,state,advance,all,port};
  }
  return [
    ["baseline blocks fresh work",async()=>{const f=fixture();f.plan.baseline_complete=false;eq((await f.advance()).reason,"baseline_incomplete");eq(f.state.creates,[])}],
    ["cancelled mission creates no originals",async()=>{const f=fixture();f.plan.cancelled=true;eq((await f.advance()).reason,"mission_cancelled");eq(f.state.creates,[])}],
    ["parallel research retains two originals across repeated wakes",async()=>{const f=fixture();eq((await f.advance()).state,"waiting");eq((await f.advance()).state,"waiting");eq(f.state.creates.map(r=>r.stage).sort(),["counterexample","derivation"])}],
    ["no synthesis before both originals selected",async()=>{const f=fixture();await f.advance();f.state.ready.add("derivation");eq((await f.advance()).state,"waiting");eq(f.state.creates.length,2)}],
    ["full journey uses seven native originals and awaits configured acceptance",async()=>{const f=fixture();f.all();const r=await f.advance();eq(r.state,"awaiting_acceptance");eq(f.state.creates.map(x=>x.stage),["derivation","counterexample","synthesis","formalization","validate","validate_axioms","independent_review"]);eq(r.candidate_sha256,sha(f.candidate));eq(f.state.creates[6].selected.length,6);eq(f.state.creates[6].validation.validation_pair_sha256,r.validation_pair_sha256);eq(f.state.creates[4].validation.command,["scripts/validate.sh"]);eq(f.state.creates[5].validation.command,["scripts/validate.sh","--axioms"]);eq((await f.advance()).state,"awaiting_acceptance");eq(f.state.creates.length,7)}],
    ["native original creation after lost ACK is recovered without replacement",async()=>{const f=fixture();f.state.loseAck="derivation";eq((await f.advance()).state,"blocked");eq(f.state.creates.length,2);eq((await f.advance()).state,"waiting");eq(f.state.creates.length,2)}],
    ["unknown original is never dispatched again",async()=>{const f=fixture();await f.advance();f.state.unknown="derivation";eq((await f.advance()).state,"waiting");eq(f.state.creates.length,2)}],
    ["overlapping wakes reuse the same two durable originals",async()=>{const f=fixture();await Promise.all([f.advance(),f.advance()]);eq(f.state.creates.length,2)}],
    ["fresh revocation denies both legs",async()=>{const f=fixture();f.state.revoked=true;eq((await f.advance()).state,"blocked");eq(f.state.creates.length,0)}],
    ["revocation after intent retention blocks the next mutation",async()=>{const f=fixture();const retain=f.port.retainIntent;f.port.retainIntent=async(...args)=>{const x=await retain(...args);f.state.revoked=true;return x};eq((await f.advance()).state,"blocked");eq(f.state.creates.length,0)}],
    ["changed approved brief cannot reuse the original",async()=>{const f=fixture();await f.advance();f.state.brief="changed";eq((await f.advance()).state,"blocked");eq(f.state.creates.length,2)}],
    ["changed selected release cannot replace already-created synthesis",async()=>{const f=fixture();f.state.ready.add("derivation");f.state.ready.add("counterexample");await f.advance();eq(f.state.creates.length,3);const a=[...f.state.originals.values()][0];a.selection.release_sha256=sha("changed");eq((await f.advance()).state,"blocked");eq(f.state.creates.length,3)}],
    ["bounded negative derivation is retained for synthesis, not a theorem",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage==="derivation")v.outcome="negative";if(r.stage==="synthesis")v.outcome="negative"};eq((await f.advance()).reason,"synthesis_no_candidate");eq(f.state.creates.length,3);eq(f.state.creates[2].selected[0].outcome,"negative")}],
    ["missing formal candidate stops validation",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage==="formalization")delete v.candidate};eq((await f.advance()).reason,"formalization_no_candidate");eq(f.state.creates.length,4)}],
    ["partial validator pair never creates reviewer",async()=>{const f=fixture();f.all();f.state.ready.delete("validate_axioms");eq((await f.advance()).state,"waiting");eq(f.state.creates.length,6)}],
    ...["exit","audit","axiom","admission","cancel","late"].map(kind=>["validator "+kind+" cannot create reviewer",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage!=="validate_axioms")return;const a=v.validation;if(kind==="exit")a.exit_code=1;if(kind==="audit")a.audit_complete=false;if(kind==="axiom")a.axioms=["sorryAx"];if(kind==="admission")a.admissions_added=1;if(kind==="cancel")a.cancelled=true;if(kind==="late")a.late_result=true};eq((await f.advance()).reason,"validator_failed_or_audit_incomplete");eq(f.state.creates.length,6)}]),
    ...["command","source","policy","candidate","unsettled","statement","unverified","output"].map(kind=>["validator "+kind+" mismatch fails closed",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage!=="validate_axioms")return;const a=v.validation;if(kind==="command")a.command=["scripts/validate.sh"];if(kind==="source")a.source_receipt_sha256=sha("other");if(kind==="policy")a.policy_sha256=sha("other");if(kind==="candidate")a.candidate_sha256=sha("other");if(kind==="unsettled")a.original_settled=false;if(kind==="statement")a.statement_sha256=sha("other");if(kind==="unverified")a.candidate_bytes_verified=false;if(kind==="output")a.output_sha256=sha("other")};await rejects(f.advance,"DELTA_V2_VALIDATION_BINDING");eq(f.state.creates.length,6)}]),
    ["validator bundle resolution waits for selected candidate",async()=>{const f=fixture();let calls=0;const resolve=f.port.resolveValidationBinding;f.port.resolveValidationBinding=async(...args)=>{calls++;return resolve(...args)};await f.advance();eq(calls,0);f.all();eq((await f.advance()).state,"awaiting_acceptance");eq(calls,2);eq(f.state.creates[4].validation.dependency_policy_sha256,f.plan.checker.dependency_policy_sha256);check(f.state.creates[4].validation.dependency_sha256!==f.state.creates[5].validation.dependency_sha256)}],
    ["unavailable validator qualification admits no replacement",async()=>{const f=fixture();f.all();f.port.resolveValidationBinding=async()=>null;eq((await f.advance()).state,"blocked");eq(f.state.creates.length,4)}],
    ["changed resolved bundle cannot replace a retained validator",async()=>{const f=fixture();f.all();f.state.ready.delete("validate_axioms");eq((await f.advance()).state,"waiting");const resolve=f.port.resolveValidationBinding;f.port.resolveValidationBinding=async(...args)=>({...await resolve(...args),dependency_sha256:sha("new bundle")});eq((await f.advance()).state,"blocked");eq(f.state.creates.length,6)}],
    ["one bundle and qualification cannot stand for both commands",async()=>{const f=fixture();f.all();f.port.resolveValidationBinding=async()=>({dependency_sha256:sha("same bundle"),resource_profile_sha256:sha("same profile"),qualification_sha256:sha("same qualification"),output_schema_sha256:sha("schema")});eq((await f.advance()).reason,"validator_binding_unavailable");eq(f.state.creates.length,4)}],
    ["shared runner identity cannot be both validator originals",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage==="validate_axioms")v.validation.job_id="validate_job"};await rejects(f.advance,"DELTA_V2_VALIDATION_ORIGINALS");eq(f.state.creates.length,6)}],
    ["candidate repository mismatch refuses validation",async()=>{const f=fixture();f.all();f.candidate.repository="other/math";await rejects(f.advance,"DELTA_V2_CANDIDATE");eq(f.state.creates.length,4)}],
    ["candidate conditional scope cannot escalate",async()=>{const f=fixture();f.all();f.candidate.claim_strength="unconditional";await rejects(f.advance,"DELTA_V2_CANDIDATE");eq(f.state.creates.length,4)}],
    ["same controlling principal cannot be reviewer",async()=>{const f=fixture();f.plan.actors.independent_review.controlling_principal=f.plan.actors.derivation.controlling_principal;await rejects(f.advance,"DELTA_V2_REVIEWER");eq(f.state.creates.length,0)}],
    ["review rejects without acceptance",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage==="independent_review")v.review.verdict="reject"};eq((await f.advance()).reason,"review_not_approved")}],
    ["review cannot promote conditional result",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage==="independent_review")v.review.claim_strength="unconditional"};await rejects(f.advance,"DELTA_V2_REVIEW_BINDING")}],
    ["review receipt must bind both original commands",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage==="independent_review")v.review.validation_pair_sha256=sha("stale")};await rejects(f.advance,"DELTA_V2_REVIEW_BINDING")}],
    ["unselected cross-installation result is not used",async()=>{const f=fixture();f.all();f.state.change=(r,v)=>{if(r.stage==="derivation")v.installation_id="foreign"};eq((await f.advance()).state,"blocked");eq(f.state.creates.length,2)}],
  ];
}
const hashForNode=sha;
