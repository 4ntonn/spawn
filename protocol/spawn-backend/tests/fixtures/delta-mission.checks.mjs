// R02 / #62. Synthetic-only Delta selection cases; not a checker, native gate,
// experiment validator, release or sponsor eligibility decision. No real mission data.
// From repository root: node --test protocol/spawn-backend/tests/fixtures/delta-mission.checks.mjs
import { createHash } from "node:crypto";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { VERSION, canonicalJson, parseEnvelope, verifyEnvelope, originalScope } from "../../src/core/research-exchange.mjs";
const sha256 = text => "sha256:"+createHash("sha256").update(text,"utf8").digest("hex");
export function deltaMissionCases() {
  const size = text => Buffer.byteLength(text,"utf8");
  const digest = value => sha256(canonicalJson(value));
  const copy = value => JSON.parse(JSON.stringify(value));
  const eq = (a,b) => canonicalJson(a) === canonicalJson(b);
  const require = (condition,code) => { if (!condition) throw Error(code); };
  const commands = [["./scripts/validate.sh"],["./scripts/validate.sh","--axioms"]];
  const allowedAxioms = ["Classical.choice","Quot.sound","propext"];
  const hash = name => digest({synthetic:name});
  const statement = "theorem no_gain (base next : Nat) (h : next ≤ base) : ¬ base < next";
  const bytes = statement + " := Nat.not_lt.mpr h\n";
  const mission = {
    version:"fixture.delta.mission.v1", theorem:"Synthetic.no_gain",
    definitions_sha256:hash("definitions"), hypotheses_sha256:hash("hypotheses"),
    parameter_range_sha256:hash("range"), statement_sha256:sha256(statement),
    claim_strength:"conditional", claim_outcome:"negative",
    attribution_sha256:hash("attributed source and authorship")
  };
  const policy = {
    toolchain_sha256:hash("toolchain"), imports_sha256:hash("imports"),
    libraries_sha256:hash("libraries"), validator_sha256:hash("validator"),
    image_sha256:hash("runner image"), admission_baseline_sha256:hash("admission baseline"),
    allowed_axioms:allowedAxioms, commands,
    limits:{wall_ms:60000,cpu_ms:120000,peak_memory_bytes:1048576,output_bytes:65536,storage_bytes:2097152}
  };
  function fixture(project="project_a", revision=1, parent=null) {
    const candidate = {
      candidate_id:"delta_candidate",revision,parent_sha256:parent,
      statement_sha256:mission.statement_sha256,producer_ref:project+":author",
      source:{kind:"git",repo_ref:project+":repo",base:"a".repeat(40),
        commit:(revision===1?"b":"d").repeat(40),tree:(revision===1?"c":"e").repeat(40),
        files:[{path:"Research/Identity.lean",sha256:sha256(bytes),size_bytes:size(bytes)}]},
      checker_policy_sha256:digest(policy),supporting_evidence:[]
    };
    const candidate_sha256=digest(candidate);
    const selected={project_ref:project,assignment:{agenda_id:"agenda",question_id:"question",assignment_id:"delta"},
      mission_sha256:digest(mission),candidate_sha256,policy_sha256:digest(policy),
      author_principal:project+":owner",author_ref:candidate.producer_ref,
      lease_generation:1,grant_epoch:1,expires_at_ms:1000,reviewer_principal:"review_project:owner",
      reviewer_ref:"review_project:reviewer", original_run_ref:project+":run:"+revision,
      experiment:{preregistration_sha256:hash(project+":plan"),attempt_id:"attempt_"+revision,
        resource_fact_ref:project+":resource:"+revision}};
    const runs=commands.map((argv,i)=>({
      argv:copy(argv), status:"pass",exit_code:0,invocation_ref:selected.original_run_ref+":"+i,
      stdout_sha256:hash("stdout"+i),stderr_sha256:hash("stderr"+i),
      resource:{wall_ms:100+i,cpu_ms:70+i,peak_memory_bytes:1000,output_bytes:150,storage_bytes:2000}
    }));
    const receipt={selection:copy(selected),runs, axioms:["Classical.choice","Quot.sound","propext"],
      admissions_added:0,axiom_audit_complete:true,evidence_class:"synthetic"};
    const verification={kind:"verification",candidate_sha256,checker_policy_sha256:digest(policy),
      receipt_sha256:digest(receipt),evidence_class:"synthetic",verdict:"pass"};
    const reviewRecord={candidate_sha256,mission_sha256:digest(mission),receipt_sha256:digest(receipt),
      reviewer_principal:selected.reviewer_principal,reviewer_ref:selected.reviewer_ref,
      claim_strength:mission.claim_strength,claim_outcome:mission.claim_outcome,
      attribution_sha256:mission.attribution_sha256,verdict:"approve"};
    const review={kind:"review",candidate_sha256,verdict:"approve",evidence_sha256:digest(reviewRecord)};
    return {selected,mission:copy(mission),policy:copy(policy),candidate,bytes,receipt,verification,reviewRecord,review};
  }
  // This is a synthetic selection predicate, not a production receipt authority.
  // expected is supplied by the independent selection; never derived from the submitted record.
  function classify(expected, x) {
    const {candidate,mission,policy,bytes,receipt,verification,reviewRecord,review}=x;
    require(eq(receipt.selection,expected),"SCOPE_OR_ORIGINAL");
    require(candidate.producer_ref===expected.author_ref,"AUTHOR");
    require(digest(candidate)===expected.candidate_sha256,"CANDIDATE");
    require(digest(mission)===expected.mission_sha256 &&
      candidate.statement_sha256===mission.statement_sha256,"STATEMENT");
    require(digest(policy)===expected.policy_sha256 &&
      candidate.checker_policy_sha256===expected.policy_sha256,"POLICY");
    require(candidate.source.kind==="git" && candidate.source.files.length===1 &&
      candidate.source.files[0].sha256===sha256(bytes) &&
      candidate.source.files[0].size_bytes===size(bytes),"SELECTED_BYTES");
    require(verification.kind==="verification" &&
      verification.candidate_sha256===expected.candidate_sha256 &&
      verification.checker_policy_sha256===expected.policy_sha256 &&
      verification.receipt_sha256===digest(receipt),"VERIFICATION_BINDING");
    require(receipt.evidence_class==="synthetic" && verification.evidence_class==="synthetic","EVIDENCE_CLASS");
    require(typeof receipt.axiom_audit_complete==="boolean" && Number.isSafeInteger(receipt.admissions_added) && receipt.admissions_added>=0 && Array.isArray(receipt.axioms),"AUDIT_SHAPE");
    require(receipt.runs.length<=commands.length,"COMMAND_SET");
    require(receipt.runs.every((run,i)=>eq(run.argv,commands[i]) &&
      run.invocation_ref===expected.original_run_ref+":"+i),"COMMAND_ORIGINAL");
    for (const run of receipt.runs) {
      require(["pass","fail","unknown","fault","cancelled"].includes(run.status),"RUN_STATUS");
      require(run.status==="pass"?run.exit_code===0:run.status==="fail"?Number.isSafeInteger(run.exit_code)&&run.exit_code>0:run.exit_code===null,"EXIT_STATUS");
      if (run.status==="pass"||run.status==="fail") {
        require(/^sha256:[a-f0-9]{64}$/.test(run.stdout_sha256)&&/^sha256:[a-f0-9]{64}$/.test(run.stderr_sha256),"OUTPUT");
      }
      // Null is explicit unknown; preserve any observed usage even on fault/cancel.
      if(run.resource!==null || run.status==="pass" || run.status==="fail")
        require(Object.keys(policy.limits).every(k=>Number.isSafeInteger(run.resource?.[k])&&run.resource[k]>=0&&run.resource[k]<=policy.limits[k]),"RESOURCE");
    }
    if (receipt.runs.some(r=>r.status==="fail")) {
      require(verification.verdict==="fail","FALSE_PASS");
      return "validation_failed";
    }
    if (receipt.runs.length!==commands.length||receipt.runs.some(r=>r.status!=="pass")||!receipt.axiom_audit_complete) {
      require(verification.verdict==="unknown","FALSE_PASS");
      return "incomplete";
    }
    require(receipt.admissions_added===0 && receipt.axioms.every(a=>policy.allowed_axioms.includes(a)),"AXIOM_POLICY");
    require(verification.verdict==="pass","VERDICT");
    if (!review||!reviewRecord) return "review_pending";
    require(expected.author_principal!==expected.reviewer_principal &&
      reviewRecord.reviewer_principal===expected.reviewer_principal &&
      reviewRecord.reviewer_ref===expected.reviewer_ref &&
      candidate.producer_ref!==expected.reviewer_ref,"INDEPENDENCE");
    require(review.kind==="review" && review.candidate_sha256===expected.candidate_sha256 &&
      review.evidence_sha256===digest(reviewRecord) && review.verdict===reviewRecord.verdict &&
      reviewRecord.candidate_sha256===expected.candidate_sha256 &&
      reviewRecord.mission_sha256===expected.mission_sha256 &&
      reviewRecord.receipt_sha256===digest(receipt) &&
      reviewRecord.attribution_sha256===mission.attribution_sha256,"REVIEW_BINDING");
    require(reviewRecord.claim_strength===mission.claim_strength &&
      reviewRecord.claim_outcome===mission.claim_outcome,"CLAIM_SCOPE");
    require(["approve","reject","inconclusive"].includes(review.verdict),"REVIEW_VERDICT");
    if (review.verdict!=="approve") return "review_not_accepted";
    return "synthetic_scoped_"+mission.claim_outcome+"_"+mission.claim_strength;
  }
  function resealReceipt(x,verdict="pass") {
    x.verification.receipt_sha256=digest(x.receipt); x.verification.verdict=verdict;
    x.reviewRecord.receipt_sha256=digest(x.receipt); x.review.evidence_sha256=digest(x.reviewRecord);
  }
  function check(expected,actual){require(expected===actual,"EXPECTED "+expected+" GOT "+actual);}
  function reject(code,fn){let actual;try{fn();}catch(e){actual=e.message;}check(code,actual);}
  function change(fn, code){return ()=>{const x=fixture(); const selected=copy(x.selected);fn(x);reject(code,()=>classify(selected,x));};}
  function envelope(x,payload,purpose,sequence,actorRef,principal) {
    const source={room_ref:"delta",project_ref:x.selected.project_ref};
    const target={room_ref:"review",project_ref:"review_project"};
    const reviewer=payload.kind==="review";
    const from=reviewer?target:source,to=reviewer?source:target;
    return {version:VERSION,assignment:x.selected.assignment,source:from,target:to,
      actor:{principal_ref:principal,installation_ref:null,agent_ref:actorRef},
      message_id:"message_"+sequence,thread_id:"thread_"+purpose,reply_to:"message_"+(sequence-1),
      sequence,original_key:"original_"+sequence,grant:{ref:"grant",epoch:x.selected.grant_epoch},
      disclosure:{decision_ref:"decision",policy_sha256:hash("disclosure"),purpose,recipient:to},
      expires_at_ms:x.selected.expires_at_ms,payload,payload_sha256:digest(payload)};
  }
  async function rejectAsync(code,fn){let actual;try{await fn();}catch(e){actual=e.message;}check(code,actual);}
  return [
    ["conditional negative result is not a sponsor claim",()=>{const x=fixture();check("synthetic_scoped_negative_conditional",classify(x.selected,x));}],
    ["selected source byte mutation",change(x=>{x.bytes+=" ";},"SELECTED_BYTES")],
    ["candidate tree mismatch",change(x=>{x.candidate.source.tree="f".repeat(40);},"CANDIDATE")],
    ["statement mismatch",change(x=>{x.mission.statement_sha256=hash("other theorem");},"STATEMENT")],
    ["policy mismatch",change(x=>{x.policy.toolchain_sha256=hash("other toolchain");},"POLICY")],
    ["unsupported axiom despite passing commands",change(x=>{x.receipt.axioms.push("sorryAx");resealReceipt(x);},"AXIOM_POLICY")],
    ["added admissions despite passing commands",change(x=>{x.receipt.admissions_added=1;resealReceipt(x);},"AXIOM_POLICY")],
    ["only first official command is incomplete",()=>{const x=fixture();x.receipt.runs.pop();resealReceipt(x,"unknown");check("incomplete",classify(x.selected,x));}],
    ["partial validation cannot be promoted to pass",change(x=>{x.receipt.runs.pop();resealReceipt(x);},"FALSE_PASS")],
    ["wrong command identity",change(x=>{x.receipt.runs[1].argv=["./scripts/validate.sh"];resealReceipt(x);},"COMMAND_ORIGINAL")],
    ["resource limit exceeded",change(x=>{x.receipt.runs[0].resource.wall_ms=60001;resealReceipt(x);},"RESOURCE")],
    ["invalid proof is not negative research acceptance",()=>{const x=fixture();x.receipt.runs[1].status="fail";x.receipt.runs[1].exit_code=1;resealReceipt(x,"fail");check("validation_failed",classify(x.selected,x));}],
    ...["unknown","fault","cancelled"].map(status=>[status+" is incomplete",()=>{const x=fixture();x.receipt.runs[1].status=status;x.receipt.runs[1].exit_code=null;x.receipt.runs[1].resource=null;resealReceipt(x,"unknown");check("incomplete",classify(x.selected,x));}]),
    ["missing reviewer",()=>{const x=fixture();x.review=null;check("review_pending",classify(x.selected,x));}],
    ["same controlling owner cannot review independently",()=>{const x=fixture();x.selected.reviewer_principal=x.selected.author_principal;x.receipt.selection=copy(x.selected);x.reviewRecord.reviewer_principal=x.selected.author_principal;resealReceipt(x);reject("INDEPENDENCE",()=>classify(x.selected,x));}],
    ["conditional claim cannot become unconditional",change(x=>{x.reviewRecord.claim_strength="unconditional";x.review.evidence_sha256=digest(x.reviewRecord);},"CLAIM_SCOPE")],
    ["historical receipt cannot certify correction",()=>{const old=fixture(),fresh=fixture("project_a",2,old.selected.candidate_sha256);reject("SCOPE_OR_ORIGINAL",()=>classify(fresh.selected,old));check("synthetic_scoped_negative_conditional",classify(fresh.selected,fresh));}],
    ["other project needs its own original",()=>{const a=fixture(),b=fixture("project_b");reject("SCOPE_OR_ORIGINAL",()=>classify(b.selected,a));check("synthetic_scoped_negative_conditional",classify(b.selected,b));}],
    ["changed experiment original cannot replay",change(x=>{x.receipt.selection.experiment.attempt_id="other";resealReceipt(x);},"SCOPE_OR_ORIGINAL")],
    ["synthetic receipt cannot assert actual checking",change(x=>{x.receipt.evidence_class="local_checker";x.verification.evidence_class="local_checker";resealReceipt(x);},"EVIDENCE_CLASS")],
    ["validation audit flag must be boolean",change(x=>{x.receipt.axiom_audit_complete="true";resealReceipt(x);},"AUDIT_SHAPE")],
    ["measured fault resources remain bounded",change(x=>{x.receipt.runs[1].status="fault";x.receipt.runs[1].exit_code=null;x.receipt.runs[1].resource.wall_ms=60001;resealReceipt(x,"unknown");},"RESOURCE")],
    ["review rejection remains unaccepted",()=>{const x=fixture();x.reviewRecord.verdict="reject";x.review.verdict="reject";x.review.evidence_sha256=digest(x.reviewRecord);check("review_not_accepted",classify(x.selected,x));}],
    ["claim outcome cannot be promoted",change(x=>{x.reviewRecord.claim_outcome="positive";x.review.evidence_sha256=digest(x.reviewRecord);},"CLAIM_SCOPE")],
    ["stale lease receipt cannot certify a fresh selection",change(x=>{x.receipt.selection.lease_generation=2;resealReceipt(x);},"SCOPE_OR_ORIGINAL")],
    ["changed grant epoch cannot certify original",change(x=>{x.receipt.selection.grant_epoch=2;resealReceipt(x);},"SCOPE_OR_ORIGINAL")],
    ["candidate, verification and review use actual exchange parser",async()=>{const x=fixture();for(const [p,purpose,n,agent,principal] of [
      [{kind:"candidate",candidate:x.candidate},"research",2,x.candidate.producer_ref,x.selected.author_principal],
      [x.verification,"verification",3,x.candidate.producer_ref,x.selected.author_principal],
      [x.review,"review",4,x.selected.reviewer_ref,x.selected.reviewer_principal]]) {
        const raw=envelope(x,p,purpose,n,agent,principal);
        const v=await verifyEnvelope(raw,sha256);
        check(digest(raw),v.envelope_sha256);
        check(digest(p),v.envelope.payload_sha256);
      }
    }],
    ["exchange original scope is stable but changed payload digest rejects",async()=>{const x=fixture();
      const a=envelope(x,x.verification,"verification",3,x.candidate.producer_ref,x.selected.author_principal);
      const b=copy(a);b.payload.verdict="unknown";
      check(originalScope(parseEnvelope(a)),originalScope(parseEnvelope(b)));
      await rejectAsync("RESEARCH_PAYLOAD_DIGEST",()=>verifyEnvelope(b,sha256));
    }],
    ["cross-project original scope is different",()=>{const a=fixture(),b=fixture("project_b");
      const ea=envelope(a,a.verification,"verification",3,a.candidate.producer_ref,a.selected.author_principal);
      const eb=envelope(b,b.verification,"verification",3,b.candidate.producer_ref,b.selected.author_principal);
      require(originalScope(parseEnvelope(ea))!==originalScope(parseEnvelope(eb)),"PROJECT_SCOPE");
    }]
  ];
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  for (const [name,run] of deltaMissionCases()) test(name,run);
}
