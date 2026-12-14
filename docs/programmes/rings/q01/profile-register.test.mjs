import {readFileSync} from 'node:fs';
import {validate} from './profile-register.validate.mjs';
const register=JSON.parse(readFileSync(new URL('./profile-register.v1.json',import.meta.url),'utf8'));
const schema=JSON.parse(readFileSync(new URL('./profile-register.schema.json',import.meta.url),'utf8'));
function cases(register,schema,validate){
 const at="2026-11-30T20:00:00Z",clone=()=>JSON.parse(JSON.stringify(register));const result=[];
 const test=(name,edit,valid,clock=at)=>{const x=clone();edit(x);const r=validate(x,schema,clock);if(r.valid!==valid||r.production_authorized!==false)throw Error(name+" expected "+valid+" got "+JSON.stringify(r));result.push(name);};
 test("baseline structurally valid; never authorized",()=>{},true);
 for (const blank of ["\uFFF9", "\uFFFB", "\u{13430}", "\u{1343F}", "\u2800", "\u3164", "\u200d", "\u0301", "\u0301\u20dd"]) {
  test("objective refuses blank rendering " + blank.codePointAt(0).toString(16), x=>x.profiles[0].objective=blank,false);
 }
 for (const prose of ["Visible 👩‍💻 work", "فارسی‌نویسی", "Cafe\u0301", "Useful notation"]) {
  test("objective preserves meaningful prose " + prose, x=>x.profiles[0].objective=prose,true);
 }
 test("missing profile",x=>x.profiles.pop(),false);
 test("duplicate profile",x=>x.profiles.push(x.profiles[0]),false);
 test("missing room kind",x=>x.declared_room_kinds.pop(),false);
 test("unknown field/private payload",x=>x.profiles[0].private_notes="sentinel",false);
 test("source pin mismatch",x=>x.common.source_contract.commit="0".repeat(40),false);
 const ev=(x,k,cls,revision=cls==="public_source"||cls==="synthetic"?x.baseline.commit:"sha256:"+"f".repeat(64),expiry="2026-12-01T00:00:00Z")=>{const p=x.profiles[0],id="e-"+k;x.evidence.push({id,profile:p.id,class:cls,revision,ref:cls==="public_source"?"https://github.com/Spawn-Backrooms/spawn/commit/"+x.baseline.commit:"receipt:sha256:"+({source:"1",test:"2",serve:"3",enabled:"4",accept:"5"}[k]||"6").repeat(64),observed_at:"2026-11-30T19:00:00Z",expires_at:expiry,reviewer:"reviewer",scope:"sha256:"+"a".repeat(64),limits:"synthetic structure only"});return {revision,evidence_id:id};};
 const observed=x=>{x.profiles[0].stages.source={state:"observed",...ev(x,"source","public_source")};};
 const synthetic=x=>{observed(x);x.profiles[0].stages.tested={state:"synthetic_pass",...ev(x,"test","synthetic")};};
 test("source alone remains non-authorizing",observed,true);
 test("synthetic pass remains non-authorizing",synthetic,true);
 test("synthetic cannot establish serving",x=>{synthetic(x);x.profiles[0].stages.serving={state:"serving",...ev(x,"serve","serving")};},false);
 test("stale source",x=>{observed(x);x.evidence[0].expires_at="2026-11-30T19:30:00Z";},false);
 test("evidence wrong profile",x=>{observed(x);x.evidence[0].profile="pnp";},false);
 test("native test wrong revision",x=>{observed(x);x.profiles[0].stages.tested={state:"native_pass",...ev(x,"test","native_qualification","r2")};},false);
 test("enabled without current serving",x=>{x.profiles[0].stages.enabled={state:"enabled",...ev(x,"enabled","activation")};},false);
 test("unverified cannot carry evidence",x=>{x.profiles[0].stages.source.revision="r1";},false);
 test("private reference",x=>x.profiles[0].next_blocker="https://github.com/private/repo",false);
 const ready=x=>{const p=x.profiles[0];p.stages.source={state:"native_observed",...ev(x,"source","native_source")};p.stages.tested={state:"native_pass",...ev(x,"test","native_qualification")};p.stages.serving={state:"serving",...ev(x,"serve","serving")};p.stages.enabled={state:"enabled",...ev(x,"enabled","activation")};p.stages.accepted={state:"accepted",...ev(x,"accept","owner_acceptance")};p.implementation_owner="implementer";p.reviewer="reviewer";p.versions.harness="fixture";p.roles.forEach(r=>r.binding="fixture");};
 test("complete synthetic receipt chain still never authorizes production",ready,true);
 test("mismatched scope cannot enable",x=>{ready(x);x.evidence.find(e=>e.class==="activation").scope="sha256:"+"b".repeat(64);},false);
 test("one receipt cannot impersonate two stages",x=>{ready(x);x.evidence.find(e=>e.class==="activation").ref=x.evidence.find(e=>e.class==="serving").ref;},false);
 test("public source cannot substitute for native source verdict",x=>{ready(x);const s=x.profiles[0].stages.source;s.state="observed";const e=x.evidence.find(e=>e.class==="native_source");e.class="public_source";e.ref="https://github.com/Spawn-Backrooms/spawn/commit/"+x.baseline.commit;},false);
 test("public source reference revision mismatch",x=>{observed(x);x.evidence[0].ref="https://github.com/Spawn-Backrooms/spawn/commit/"+"0".repeat(40);},false);
 test("native qualification reviewer must match",x=>{ready(x);x.evidence.find(e=>e.class==="native_qualification").reviewer="other";},false);
 test("native revision must be exact opaque release identity",x=>{ready(x);for(const e of x.evidence)e.revision="main";for(const s of Object.values(x.profiles[0].stages))s.revision="main";},false);
 test("self-review cannot enable",x=>{ready(x);x.profiles[0].reviewer=x.profiles[0].implementation_owner;},false);
 test("revoked/stale activation receipt cannot accept",x=>{ready(x);x.evidence.find(e=>e.class==="activation").expires_at="2026-11-30T19:30:00Z";},false);
 test("unknown controller role cannot enable",x=>{ready(x);x.profiles[0].roles[0].binding="unassigned";},false);
 test("native receipt cannot claim two profiles", x => {
  const first = x.profiles[0], other = x.profiles[1];
  first.stages.source = {state:"native_observed", ...ev(x, "source", "native_source")};
  const copy = {...x.evidence[0], id:"second-source", profile:other.id};
  x.evidence.push(copy);
  other.stages.source = {state:"native_observed", revision:copy.revision, evidence_id:copy.id};
 }, false);
 test("calendar overflow in observation", x => {
  observed(x); x.evidence[0].observed_at = "2026-02-31T00:00:00Z";
 }, false);
 test("calendar overflow in expiration", x => {
  observed(x); x.evidence[0].expires_at = "2026-11-31T00:00:00Z";
 }, false);
 test("ambiguous validation clock", () => {}, false, "November 30, 2026");
 test("a later observation within the same millisecond is rejected", x => {
  observed(x); x.evidence[0].observed_at = "2026-11-30T20:00:00.0009Z";
 }, false, "2026-11-30T20:00:00.0001Z");
 test("equivalent observation and clock fractions precede a later exact expiry", x => {
  observed(x); x.evidence[0].observed_at = "2026-11-30T20:00:00.0001000+00:00";
  x.evidence[0].expires_at = "2026-11-30T20:00:00.0001000000000000000001Z";
 }, true, "2026-11-30T20:00:00.0001Z");
 test("unreferenced native evidence still requires its exact verdict", x => {
  ev(x, "accept", "owner_acceptance", "not-a-release");
 }, false);
 test("valid unreferenced evidence is allowed", x => {
  ev(x, "source", "public_source");
 }, true);
 for (const repository of ["spawn", "backroom-rings"]) {
  for (const route of ["blob", "commit"]) {
   test("pins a public " + repository + " " + route + " URL", x => {
    observed(x);
    const path = route === "blob" ? "/docs/register.md" : "";
    x.evidence[0].ref = `https://github.com/Spawn-Backrooms/${repository}/${route}/${x.baseline.commit}${path}`;
   }, true);
  }
 }
 test("public evidence reads the revision from the GitHub ref, not a file path", x => {
  observed(x);
  x.evidence[0].ref = `https://github.com/Spawn-Backrooms/spawn/blob/${"0".repeat(40)}/archive/commit/${x.baseline.commit}`;
 }, false);
 const qualification = x => {
  const p = x.profiles[0];
  p.implementation_owner = "implementer";
  p.reviewer = "reviewer";
  p.stages.source = {state:"native_observed", ...ev(x, "source", "native_source")};
  p.stages.tested = {state:"native_pass", ...ev(x, "test", "native_qualification")};
 };
 test("qualification with its recorded independent reviewer can precede activation", qualification, true);
 test("qualification requires its recorded reviewer before activation", x => {
  qualification(x);
  x.evidence.find(e => e.class === "native_qualification").reviewer = "other";
 }, false);
 test("qualification requires an assigned independent reviewer", x => {
  qualification(x);
  x.profiles[0].reviewer = "unassigned";
  x.evidence.find(e => e.class === "native_qualification").reviewer = "unassigned";
 }, false);
 test("implementation owner cannot qualify their own work before activation", x => {
  qualification(x);
  x.profiles[0].implementation_owner = x.profiles[0].reviewer;
 }, false);
 // Identity fields are compared exactly (owner against reviewer, both and
 // role bindings against the "unassigned" sentinel), so a spelling that
 // renders as the same identity must not count as a different one: an
 // invisible suffix, padding, or a blank-rendering value is not an
 // independent reviewer, an assigned owner, or a bound role.
 test("an invisible suffix cannot make the owner their own reviewer", x => {
  ready(x);
  x.profiles[0].reviewer = "implementer\u200b";
  for (const e of x.evidence) e.reviewer = "implementer\u200b";
 }, false);
 test("a padded reviewer is not a distinct identity", x => {
  ready(x);
  x.profiles[0].reviewer = " reviewer ";
  for (const e of x.evidence) e.reviewer = " reviewer ";
 }, false);
 test("an invisible suffix cannot disguise the unassigned reviewer", x => {
  qualification(x);
  x.profiles[0].reviewer = "unassigned\u200b";
  x.evidence.find(e => e.class === "native_qualification").reviewer = "unassigned\u200b";
 }, false);
 test("a blank-rendering owner is not an assigned owner", x => {
  ready(x);
  x.profiles[0].implementation_owner = "\u200b\u2800";
 }, false);
 test("a lone combining mark is not an assigned owner", x => {
  ready(x);
  x.profiles[0].implementation_owner = "\u0301";
 }, false);
 test("an enclosing mark alone is not a reviewer", x => {
  ready(x);
  x.profiles[0].reviewer = "\u20d0";
  for (const e of x.evidence) e.reviewer = "\u20d0";
 }, false);
 test("an invisible suffix cannot disguise an unassigned role binding", x => {
  ready(x);
  x.profiles[0].roles[0].binding = "unassigned\u00ad";
 }, false);
 test("a lone surrogate in register text is refused", x => {
  x.profiles[0].objective = "ship \ud800 it";
 }, false);
 test("a bidi override in register text is refused", x => {
  x.profiles[0].next_blocker = "blocked \u202euntil review";
 }, false);
 test("a decomposed spelling cannot make the owner their own reviewer", x => {
  ready(x);
  x.profiles[0].implementation_owner = "cafe\u0301-owner";
  x.profiles[0].reviewer = "caf\u00e9-owner";
  for (const e of x.evidence) e.reviewer = "caf\u00e9-owner";
 }, false);
 test("distinct composed accented owner and reviewer stay valid", x => {
  ready(x);
  x.profiles[0].implementation_owner = "caf\u00e9-owner";
  x.profiles[0].reviewer = "caf\u00e9-reviewer";
  for (const e of x.evidence) e.reviewer = "caf\u00e9-reviewer";
 }, true);
 return result;
}
const result=cases(register,schema,validate);
for(const name of result) console.log('PASS '+name);
console.log(result.length+' structural cases passed; no production authorization');
