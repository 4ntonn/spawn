// S5 native orchestration. Only an installed authority port may supply a plan,
// original observations, selected releases or fresh admission. No browser DTO
// is an authority, no second jobs/Bank ledger is created here.
export const DELTA_MISSION_PROTOCOL = "spawn.slop-cash.mission-v2";
export const DELTA_STAGES = Object.freeze([
  "derivation", "counterexample", "synthesis", "formalization",
  "validate", "validate_axioms", "independent_review",
]);
const commands = Object.freeze({
  validate: Object.freeze(["scripts/validate.sh"]),
  validate_axioms: Object.freeze(["scripts/validate.sh", "--axioms"]),
});
const allowedAxioms = new Set(["propext", "Classical.choice", "Quot.sound"]);
const digest = v => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v);
const git = v => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const id = v => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const require = (ok, code) => { if (!ok) throw new Error("DELTA_V2_" + code); };
const copy = v => structuredClone(v);

function assertPlan(plan) {
  require(plan?.version === DELTA_MISSION_PROTOCOL &&
    ["owner_id","project_id","room_id","mission_id","work_id"].every(k=>id(plan[k])) &&
    integer(plan.mission_revision) && plan.mission_revision > 0 &&
    integer(plan.room_revision) && integer(plan.work_revision) && plan.work_revision > 0 && digest(plan.work_sha256) &&
    ["mission_sha256","baseline_sha256","target_sha256","source_binding_sha256",
      "mandate_sha256","knowledge_release_sha256"].every(k=>digest(plan[k])) &&
    plan.baseline_mission_sha256 === plan.mission_sha256 &&
    typeof plan.cancelled === "boolean" && typeof plan.baseline_complete === "boolean",
    "PLAN");
  require(plan.actors && Object.keys(plan.actors).length === 5, "ACTORS");
  for (const role of DELTA_STAGES.filter(s=>!commands[s])) {
    const a = plan.actors[role];
    require(a && ["owner_id","project_id","room_id","installation_id","bot_id","controlling_principal"].every(k=>id(a[k])) &&
      integer(a.room_revision) && integer(a.grant_epoch) && a.grant_epoch > 0 &&
      integer(a.delivery_ms) && a.delivery_ms>=60000 && a.delivery_ms<=604800000 &&
      digest(a.grant_sha256) && digest(a.capability_sha256), "ACTOR");
  }
  const reviewer = plan.actors.independent_review.controlling_principal;
  require(DELTA_STAGES.slice(0,4).every(role=>plan.actors[role].controlling_principal!==reviewer), "REVIEWER");
  require(plan.checker && ["policy_sha256","toolchain_sha256","image_sha256","dependency_policy_sha256",
    "statement_sha256","imports_sha256","axiom_policy_sha256"].every(k=>digest(plan.checker[k])) &&
    digest(plan.checker.validate_resource_policy_sha256) && digest(plan.checker.validate_axioms_resource_policy_sha256) &&
    typeof plan.checker.repository==="string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(plan.checker.repository) &&
    id(plan.checker.repository_id) && git(plan.checker.base) &&
    ["conditional","unconditional"].includes(plan.checker.claim_strength),
    "CHECKER");
}

function selectedCandidate(value, plan, hash) {
  require(value && ["repository","repository_id"].every(k=>id(value[k]) || (k==="repository" &&
    typeof value[k]==="string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value[k]))) &&
    ["base","head","tree"].every(k=>git(value[k])) &&
    ["source_receipt_sha256","files_sha256","statement_sha256","imports_sha256","attribution_sha256",
     "axiom_policy_sha256"].every(k=>digest(value[k])) &&
    value.repository===plan.checker.repository && value.repository_id===plan.checker.repository_id &&
    value.base===plan.checker.base && value.statement_sha256===plan.checker.statement_sha256 &&
    value.imports_sha256===plan.checker.imports_sha256 &&
    value.axiom_policy_sha256===plan.checker.axiom_policy_sha256 &&
    value.claim_strength===plan.checker.claim_strength &&
    ["proof","counterexample","negative"].includes(value.claim_kind) &&
    digest(hash(value)), "CANDIDATE");
  return hash(value);
}

function assertObservation(request, original, hash) {
  require(original && ["absent","unknown","active","selected","failed","cancelled"].includes(original.state), "ORIGINAL");
  if (original.state === "absent") {
    require(Object.keys(original).length===1,"ABSENCE");
    return;
  }
  require(original.request_sha256===hash(request) &&
    original.original_key===request.original_key &&
    id(original.native_id), "ORIGINAL_BINDING");
  if (original.state!=="selected") return;
  const s=original.selection;
  require(s && digest(s.release_sha256) && digest(s.artifact_sha256) &&
    digest(s.native_receipt_sha256) && ["result","negative","unknown"].includes(s.outcome), "SELECTION");
  if (request.actor) {
    require(s.controlling_principal===request.actor.controlling_principal &&
      s.installation_id===request.actor.installation_id &&
      s.grant_epoch===request.actor.grant_epoch, "PRODUCER");
  }
}

// Runner receipts and their measured-resource / termination facts must be
// authenticated and resolved from the original native funded compute operation
// by the installed port before arriving here. A successful process alone is
// never enough to prove a declaration or discharge its hypotheses.
function validationPass(request, selection) {
  const v=selection.validation;
  const expected=request.validation;
  require(v && v.candidate_sha256===expected.candidate_sha256 &&
    v.policy_sha256===expected.policy_sha256 && v.source_receipt_sha256===expected.source_receipt_sha256 &&
    v.toolchain_sha256===expected.toolchain_sha256 && v.image_sha256===expected.image_sha256 &&
    v.dependency_policy_sha256===expected.dependency_policy_sha256 && v.resource_policy_sha256===expected.resource_policy_sha256 &&
    v.dependency_sha256===expected.dependency_sha256 && v.resource_profile_sha256===expected.resource_profile_sha256 &&
    v.qualification_sha256===expected.qualification_sha256 && v.output_schema_sha256===expected.output_schema_sha256 &&
    v.statement_sha256===expected.statement_sha256 && v.imports_sha256===expected.imports_sha256 &&
    v.axiom_policy_sha256===expected.axiom_policy_sha256 && v.candidate_bytes_verified===true &&
    Array.isArray(v.command) && JSON.stringify(v.command)===JSON.stringify(expected.command) &&
    ["manifest_sha256","runner_receipt_sha256","output_sha256","log_sha256",
      "termination_sha256","measured_resources_sha256","settlement_sha256","checker_evidence_sha256"].every(k=>digest(v[k])) &&
    id(v.job_id) && id(v.runtime_id) &&
    v.runner_receipt_sha256===selection.native_receipt_sha256 && v.output_sha256===selection.artifact_sha256 &&
    typeof v.late_result==="boolean" && typeof v.cancelled==="boolean" &&
    v.original_settled===true && v.process_tree_empty===true &&
    Number.isSafeInteger(v.exit_code), "VALIDATION_BINDING");
  if (selection.outcome!=="result" || v.exit_code!==0 || v.late_result || v.cancelled ||
      v.reason!=="completed") return false;
  if (request.stage==="validate_axioms") {
    return v.audit_complete===true && v.admissions_added===0 &&
      Array.isArray(v.axioms) && v.axioms.every(a=>allowedAxioms.has(a));
  }
  return true;
}

function projection(plan) {
  const {cancelled:_,baseline_complete:__, ...immutable}=plan;
  return immutable;
}

// One bounded wake creates or recovers only the next ready native originals.
// The two independent research legs and two separately authorized validator
// legs can run concurrently. The native host owns all real dispatch and holds.
export function createDeltaMissionDriver({ port, roleProfiles }) {
  require(port && ["readPlan","readOriginal","ensureOriginal","retainIntent","assertCurrent","resolveRoleBrief","resolveValidationBinding","hash"].every(k=>typeof port[k]==="function"),"PORT");
  const hash=v=>port.hash(v);
  const profiles=new Map(roleProfiles().map(p=>[p.role,p]));
  require(profiles.size===5 && DELTA_STAGES.filter(s=>!commands[s]).every(s=>profiles.has(s)),"PROFILE");
  const makeRequest=(plan,stage,selected,candidate=null,validation=null)=>{
    const actor=commands[stage]?null:plan.actors[stage];
    const key=hash({version:DELTA_MISSION_PROTOCOL,owner_id:plan.owner_id,project_id:plan.project_id,
      mission_id:plan.mission_id,mission_revision:plan.mission_revision,work_id:plan.work_id,work_revision:plan.work_revision,stage});
    return {
      version:DELTA_MISSION_PROTOCOL, original_key:"delta-v2-"+key.slice(7), stage,
      plan_sha256:hash(projection(plan)), mission_sha256:plan.mission_sha256, mission_id:plan.mission_id,
      mission_revision:plan.mission_revision, owner_id:plan.owner_id, project_id:plan.project_id, room_id:plan.room_id,
      room_revision:plan.room_revision,work_id:plan.work_id,work_revision:plan.work_revision,work_sha256:plan.work_sha256,
      mandate_sha256:plan.mandate_sha256, source_binding_sha256:plan.source_binding_sha256,
      target_sha256:plan.target_sha256, baseline_sha256:plan.baseline_sha256,
      knowledge_release_sha256:plan.knowledge_release_sha256, actor:copy(actor),
      role_profile:actor?copy(profiles.get(stage)):null,role_brief_sha256:null,
      selected:copy(selected), candidate:copy(candidate), validation:copy(validation),
    };
  };
  const selectedRef=(request,original)=>({
    stage:request.stage,original_key:request.original_key,native_id:original.native_id,
    request_sha256:original.request_sha256,release_sha256:original.selection.release_sha256,
    artifact_sha256:original.selection.artifact_sha256,
    native_receipt_sha256:original.selection.native_receipt_sha256,selection_sha256:hash(original.selection),
    outcome:original.selection.outcome,
  });
  async function advance(session,missionId) {
    require(id(missionId),"MISSION");
    const plan=copy(await port.readPlan(session,missionId));
    assertPlan(plan);
    require(plan.mission_id===missionId,"MISSION");
    const selected=[], originals=[];
    const result=(state,reason=null)=>({state,reason,originals:copy(originals),selected:copy(selected)});
    if (plan.cancelled) return result("blocked","mission_cancelled");
    if (!plan.baseline_complete) return result("blocked","baseline_incomplete");
    async function stage(request) {
      if(request.actor) {
        const briefHash=await port.resolveRoleBrief(session,copy(request));
        require(digest(briefHash),"ROLE_BRIEF");
        request={...request,role_brief_sha256:briefHash};
      }
      await port.assertCurrent(session,request,"read");
      // The retained native command journal pins the exact immutable request.
      // If a dependency/release or actor changed within the same mission
      // revision the host must reject, never allocate a replacement key.
      let original=await port.readOriginal(session,request);
      assertObservation(request,original,hash);
      if (original.state==="absent") {
        await port.assertCurrent(session,request,"fresh");
        const retained=await port.retainIntent(session,request);
        require(retained===hash(request),"INTENT");
        await port.assertCurrent(session,request,"fresh");
        // ensureOriginal must use the same original key, native idempotence and
        // a final current-authority fence. No direct provider replay is allowed.
        original=await port.ensureOriginal(session,request);
        assertObservation(request,original,hash);
        require(original.state!=="absent","ENSURE_ABSENT");
      }
      await port.assertCurrent(session,request,"read");
      return {request,original};
    }
    async function group(requests) {
      // Wait for all legs even when one faults so the caller never mistakes a
      // partial dispatch for no effect. On retry the exact native originals
      // are read before any new admission.
      const observations=await Promise.allSettled(requests.map(stage));
      const out=[];
      for (let i=0;i<observations.length;i++) {
        const r=observations[i];
        if(r.status==="rejected") {
          const code=r.reason?.code??r.reason?.message;
          originals.push({stage:requests[i].stage,original_key:requests[i].original_key,state:"unknown",
            ...(typeof code==="string" && /^(DELTA_V2|SLOP_CASH|OWNER_ASSIGNMENT|SESSION|EXTERNAL)_[A-Z0-9_]{1,100}$/.test(code)?{blocker:code}:{})});
          continue;
        }
        const {request,original}=r.value;
        originals.push({stage:request.stage,original_key:request.original_key,state:original.state,native_id:original.native_id});
        if(original.state==="selected") { selected.push(selectedRef(request,original)); out.push(r.value); }
      }
      if (observations.some(r=>r.status==="rejected")) return {state:"blocked",reason:"original_or_authority_unknown"};
      if (observations.some(r=>["failed","cancelled"].includes(r.value.original.state))) return {state:"blocked",reason:"native_terminal_failure"};
      if (out.length!==requests.length) return {state:"waiting",reason:"original_not_selected"};
      return {out};
    }
    let g=await group([makeRequest(plan,"derivation",[]),makeRequest(plan,"counterexample",[])]);
    if(!g.out) return result(g.state,g.reason);
    g=await group([makeRequest(plan,"synthesis",selected.slice())]);
    if(!g.out) return result(g.state,g.reason);
    if(g.out[0].original.selection.outcome!=="result") return result("bounded_stop","synthesis_no_candidate");
    g=await group([makeRequest(plan,"formalization",selected.slice())]);
    if(!g.out) return result(g.state,g.reason);
    const formal=g.out[0].original.selection;
    if(formal.outcome!=="result" || !formal.candidate) return result("bounded_stop","formalization_no_candidate");
    const candidate=copy(formal.candidate), candidateHash=selectedCandidate(candidate,plan,hash);
    const validationRequests=["validate","validate_axioms"].map(stage=>makeRequest(plan,stage,selected.slice(),candidate,{
      candidate_sha256:candidateHash,source_receipt_sha256:candidate.source_receipt_sha256,
      statement_sha256:candidate.statement_sha256,imports_sha256:candidate.imports_sha256,axiom_policy_sha256:candidate.axiom_policy_sha256,
      policy_sha256:plan.checker.policy_sha256,toolchain_sha256:plan.checker.toolchain_sha256,
      image_sha256:plan.checker.image_sha256,dependency_policy_sha256:plan.checker.dependency_policy_sha256,
      resource_policy_sha256:plan.checker[stage+"_resource_policy_sha256"],command:[...commands[stage]],
    }));
    // Resolve both exact installed bundles before creating either new original.
    // A historical original can be recovered separately if fresh qualification closes.
    let boundRequests;
    try {
      boundRequests=await Promise.all(validationRequests.map(async request=>{
        const binding=await port.resolveValidationBinding(session,copy(request));
        const keys=["dependency_sha256","resource_profile_sha256","qualification_sha256","output_schema_sha256"];
        require(binding && Object.keys(binding).length===keys.length && keys.every(k=>digest(binding[k])),"VALIDATOR_BINDING_UNAVAILABLE");
        return {...request,validation:{...request.validation,...Object.fromEntries(keys.map(k=>[k,binding[k]]))}};
      }));
      require(["dependency_sha256","resource_profile_sha256","qualification_sha256"].every(k=>
        boundRequests[0].validation[k]!==boundRequests[1].validation[k]),"VALIDATOR_BINDING_CONFLICT");
    } catch {
      return result("blocked","validator_binding_unavailable");
    }
    g=await group(boundRequests);
    if(!g.out) return result(g.state,g.reason);
    const runs=g.out.map(x=>x.original.selection.validation);
    if(!g.out.every(x=>validationPass(x.request,x.original.selection))) return result("bounded_stop","validator_failed_or_audit_incomplete");
    require(runs[0].job_id!==runs[1].job_id && runs[0].runtime_id!==runs[1].runtime_id &&
      runs[0].manifest_sha256!==runs[1].manifest_sha256 &&
      runs[0].runner_receipt_sha256!==runs[1].runner_receipt_sha256 &&
      runs[0].dependency_sha256!==runs[1].dependency_sha256 &&
      runs[0].resource_profile_sha256!==runs[1].resource_profile_sha256 &&
      runs[0].qualification_sha256!==runs[1].qualification_sha256, "VALIDATION_ORIGINALS");
    const pairSha=hash(g.out.map(x=>({request_sha256:x.original.request_sha256,
      receipt_sha256:x.original.selection.native_receipt_sha256,validation:x.original.selection.validation})));
    g=await group([makeRequest(plan,"independent_review",selected.slice(),candidate,
      {candidate_sha256:candidateHash,validation_pair_sha256:pairSha})]);
    if(!g.out) return result(g.state,g.reason);
    const s=g.out[0].original.selection, review=s.review;
    require(review && review.candidate_sha256===candidateHash && review.validation_pair_sha256===pairSha &&
      review.target_sha256===plan.target_sha256 && review.attribution_sha256===candidate.attribution_sha256 &&
      review.claim_strength===candidate.claim_strength && review.claim_kind===candidate.claim_kind &&
      ["approve","reject","inconclusive"].includes(review.verdict), "REVIEW_BINDING");
    if (s.outcome!=="result" || review.verdict!=="approve") return result("bounded_stop","review_not_approved");
    // Only the configured acceptance authority may commit accepted knowledge.
    return {...result("awaiting_acceptance"),candidate_sha256:candidateHash,
      validation_pair_sha256:pairSha,review_receipt_sha256:s.native_receipt_sha256};
  }
  return Object.freeze({advance});
}
