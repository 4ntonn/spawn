import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { canonicalRepositoryData as canonical } from "../src/contracts.ts";
import { CANDIDATE_SOURCE_VERSION, parseCandidateSourceSelection, verifyCandidateSource } from "../src/candidate-source-v2.mjs";
import { materializeCandidateCheckout, recoverCandidateCheckout } from "../src/candidate-checkout-v2.mjs";

const hex=bytes=>createHash("sha256").update(bytes).digest("hex");
const H=value=>"sha256:"+hex(canonical(value));
const h=bytes=>"sha256:"+hex(bytes);
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const proof="ArkLib/Research/ProximityGap/Example.lean",added="ArkLib/Research/ProximityGap/New/Bound.lean";
const required=[".gitmodules","lake-manifest.json","lakefile.toml","lean-toolchain","scripts/arklib-upstream.json","scripts/lake-locked.sh","scripts/requirements-validation.txt","scripts/validate.sh"];
const signal=()=>new AbortController().signal;
function fixture(t,change=()=>{}){
  const dir=mkdtempSync(join(homedir(),".delta-candidate-test-")),repo=join(dir,"repo"),input=join(dir,"input"),dest=join(dir,"retained");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const d of [repo,input,dest])mkdirSync(d,{mode:0o700});
  for(const type of ["blob","tree","commit"])mkdirSync(join(input,type),{mode:0o700});
  const git=(...args)=>execFileSync("git",["-C",repo,...args],{env:{...process.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_AUTHOR_NAME:"Fixture",GIT_AUTHOR_EMAIL:"fixture@example.invalid",GIT_COMMITTER_NAME:"Fixture",GIT_COMMITTER_EMAIL:"fixture@example.invalid",GIT_AUTHOR_DATE:"2026-01-01T00:00:00Z",GIT_COMMITTER_DATE:"2026-01-01T00:00:00Z"}});
  const text=(...args)=>git(...args).toString("utf8").trim();
  const put=(path,bytes)=>{const full=join(repo,path);mkdirSync(dirname(full),{recursive:true});writeFileSync(full,bytes);};
  git("init","--quiet","--object-format=sha1");
  for(const path of required)put(path,path===".gitmodules"?"# no submodules\n":"baseline "+path+"\n");
  put(proof,"theorem baseline : True := trivial\n");put("README.md","fixture\n");
  git("add",".");git("commit","--quiet","-m","baseline");
  const base=text("rev-parse","HEAD");
  put(proof,"theorem candidate : True := trivial\n");put(added,"theorem bound : True := trivial\n");
  change({repo,git,put,base});git("add","-A");git("commit","--quiet","-m","selected candidate");
  const head=text("rev-parse","HEAD");
  const objects=new Map();
  const object=(kind,oid)=>{
    if(!objects.has(oid)){
      const bytes=git("cat-file",kind,oid);objects.set(oid,{kind,bytes});
      writeFileSync(join(input,kind,oid),bytes,{mode:0o600});
    }
    return objects.get(oid).bytes;
  };
  function snapshot(commit){
    const tree=text("rev-parse",commit+"^{tree}");object("tree",tree);
    const files=[],gitlinks=[];
    for(const row of git("ls-tree","-r","-t","-z",commit).toString("utf8").split("\0").filter(Boolean)){
      const [left,path]=row.split("\t"),[mode,kind,oid]=left.split(" ");
      if(kind==="tree"){object(kind,oid);continue;}
      if(kind==="commit"){gitlinks.push({path,commit:oid});continue;}
      const bytes=object(kind,oid);files.push({path,mode,git_blob_sha:oid,sha256:hex(bytes),bytes:bytes.length});
    }
    files.sort((a,b)=>compare(a.path,b.path));gitlinks.sort((a,b)=>compare(a.path,b.path));
    return {pin:{commit,tree,commit_sha256:h(object("commit",commit)),files_sha256:H({files,gitlinks})},files};
  }
  const b=snapshot(base),a=snapshot(head),before=new Map(b.files.map(f=>[f.path,f]));
  const selected=a.files.filter(f=>[proof,added].includes(f.path)).map(f=>({path:f.path,before_oid:before.get(f.path)?.git_blob_sha??null,after_oid:f.git_blob_sha,after_sha256:"sha256:"+f.sha256,bytes:f.bytes}));
  const selection={version:CANDIDATE_SOURCE_VERSION,repository:"SlopDotCash/proximityprize",repository_id:"1334780197",
    mission_sha256:H("mission"),target_sha256:H("target"),source_binding_sha256:H("source"),approval_sha256:H("approval"),checker_policy_sha256:H("policy"),
    base:b.pin,head:a.pin,changes:selected,required_files:required.map(path=>({path,sha256:"sha256:"+before.get(path).sha256})).sort((a,b)=>compare(a.path,b.path)),
    statement_sha256:H("statement"),imports_sha256:H("imports"),axiom_policy_sha256:H("axioms"),attribution_sha256:H("authors"),claim_strength:"conditional",claim_kind:"negative"};
  const read=async(kind,id,max)=>{const value=objects.get(id);assert(value&&value.kind===kind&&value.bytes.length<=max);return value.bytes;};
  return {dir,repo,input,dest,base,head,selection,objects,read,git,headFiles:a.files,baseFiles:b.files};
}
const verify=f=>verifyCandidateSource(f.selection,f.read,signal());
const prepare=(f,authorize=async()=>true)=>materializeCandidateCheckout({selection:f.selection,inputDirectory:f.input,destinationParent:f.dest,authorize,signal:signal()});
const recover=(f,r,authorize=async()=>true)=>recoverCandidateCheckout({selection:f.selection,checkoutRoot:r.directory,expectedReceipt:r.receipt,authorize,signal:signal()});
const code=name=>({code:"SLOP_CASH_CANDIDATE_"+name});

test("real Git source closure derives both exact snapshots and selected proof bytes",async t=>{
  const f=fixture(t),source=await verify(f);
  assert.deepEqual(source.files,f.headFiles);assert.equal(source.evidence.file_count,f.headFiles.length);
  assert.equal(source.evidence.object_count,f.objects.size);assert.equal(source.evidence.execution_admitted,false);
  const copied=source.readFile(proof);copied.fill(0);
  assert.equal(source.readFile(proof).toString(),"theorem candidate : True := trivial\n");
  assert.throws(()=>source.readFile("missing"),code("FILE_NOT_SELECTED"));
});
test("root checkout uses real Git head, parent and tree; recovery works without original input",async t=>{
  const f=fixture(t),r=await prepare(f);
  // A Git command may refresh the index; exercise Git on a disposable copy.
  const probe=join(f.dir,"git-probe");cpSync(r.directory,probe,{recursive:true,verbatimSymlinks:true});
  const git=(...args)=>execFileSync("git",["-C",probe,...args],{env:{...process.env,GIT_OPTIONAL_LOCKS:"0",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"}}).toString().trim();
  assert.equal(git("rev-parse","HEAD"),f.head);assert.equal(git("rev-parse","HEAD^"),f.base);
  assert.equal(git("rev-parse","HEAD^{tree}"),f.selection.head.tree);
  assert.equal(git("rev-list","--count","HEAD"),"2");git("diff","--exit-code","HEAD");git("fsck","--no-reflogs");
  assert.equal(r.candidate.source_receipt_sha256,r.receipt.source_receipt_sha256);assert.equal(r.receipt.execution_admitted,false);
  rmSync(f.input,{recursive:true,force:true});const again=await recover(f,r);assert.deepEqual(again,r);
});
test("an unapproved script change fails before candidate acquisition",async t=>{
  const f=fixture(t,({put})=>put("scripts/validate.sh","changed\n"));await assert.rejects(verify(f),code("POLICY_CHANGED"));
});
test("an extra unrelated source change is rejected",async t=>{
  const f=fixture(t,({put})=>put("README.md","unapproved\n"));await assert.rejects(verify(f),code("CHANGE_SCOPE"));
});
test("an unselected additional Lean file is rejected",async t=>{
  const f=fixture(t,({put})=>put("ArkLib/Research/ProximityGap/Other.lean","theorem other : True := trivial\n"));await assert.rejects(verify(f),code("CHANGE_SELECTION"));
});
test("an executable proof file is rejected",async t=>{
  const f=fixture(t,({repo})=>chmodSync(join(repo,proof),0o755));await assert.rejects(verify(f),code("CHANGE_SCOPE"));
});
test("deleted baseline file is rejected",async t=>{
  const f=fixture(t,({repo})=>rmSync(join(repo,"README.md")));await assert.rejects(verify(f),code("DELETION"));
});
test("symlink escaping the verified tree is rejected",async t=>{
  const f=fixture(t,({repo})=>{symlinkSync("../../etc/passwd",join(repo,"bad-link"));});await assert.rejects(verify(f),code("SYMLINK"));
});
test("a selected file with non-UTF8 or NUL bytes cannot be a Lean candidate",async t=>{
  const f=fixture(t,({put})=>put(proof,Buffer.from([0,255])));await assert.rejects(verify(f),code("PROOF_ENCODING"));
});
test("candidate must be direct child of the selected base",async t=>{
  const f=fixture(t,({git})=>{git("commit","--allow-empty","--quiet","-m","intermediate");});await assert.rejects(verify(f),code("HEAD_PARENT"));
});
for(const [name,mutate,expected] of [
  ["commit SHA-256",s=>s.head.commit_sha256=H("other"),"COMMIT_DIGEST"],
  ["head tree",s=>s.head.tree=s.base.tree,"EMPTY"],
  ["head file inventory",s=>s.head.files_sha256=H("other"),"FILES_DIGEST"],
  ["selected changed bytes",s=>s.changes[0].after_sha256=H("other"),"CHANGE_SELECTION"],
  ["selected previous blob",s=>s.changes[0].before_oid="1".repeat(40),"CHANGE_SELECTION"],
  ["checker policy file",s=>s.required_files[0].sha256=H("other"),"POLICY_CHANGED"],
  ["repository",s=>s.repository="elsewhere/proof","REPOSITORY"],
  ["duplicate change",s=>s.changes.push(s.changes.at(-1)),"CHANGE_LIMIT"],
  ["path traversal",s=>s.changes[0].path="ArkLib/Research/ProximityGap/../escape.lean","CHANGE"],
  ["missing policy file",s=>s.required_files.pop(),"POLICY_FILES"],
])test("rejects changed "+name,async t=>{const f=fixture(t);mutate(f.selection);await assert.rejects(verify(f),code(expected));});
test("corrupt object bytes fail cryptographic verification",async t=>{
  const f=fixture(t);const read=async(kind,id,max)=>{const b=await f.read(kind,id,max);if(id===f.selection.head.commit){const corrupt=Buffer.from(b);corrupt[0]^=1;return corrupt;}return b;};
  await assert.rejects(verifyCandidateSource(f.selection,read,signal()),code("OBJECT_HASH"));
});
test("cancelled input never starts an object read",async t=>{
  const f=fixture(t),controller=new AbortController();controller.abort();let count=0;
  await assert.rejects(verifyCandidateSource(f.selection,async()=>{count++;},controller.signal),{name:"AbortError"});assert.equal(count,0);
});
test("revoked source preparation never publishes a checkout",async t=>{
  const f=fixture(t);let calls=0;await assert.rejects(prepare(f,async()=>++calls===1),code("AUTHORITY"));assert.deepEqual(readdirSync(f.dest),[]);
});
test("extra raw object is denied; no arbitrary input directory contents retained",async t=>{
  const f=fixture(t);writeFileSync(join(f.input,"blob","f".repeat(40)),"extra");await assert.rejects(prepare(f),{code:"SLOP_CASH_DEPENDENCY_INPUT_LAYOUT"});assert.deepEqual(readdirSync(f.dest),[]);
});
test("recovery denies changed worktree bytes",async t=>{
  const f=fixture(t),r=await prepare(f),path=join(r.directory,proof);chmodSync(path,0o600);writeFileSync(path,"tampered\n");chmodSync(path,0o400);
  await assert.rejects(recover(f,r),e=>e.code==="SLOP_CASH_ROOT_GIT_FILE"||e.code==="SLOP_CASH_ROOT_GIT_WORKTREE");
});
test("recovery denies changed receipt and current read revocation",async t=>{
  const f=fixture(t),r=await prepare(f);await assert.rejects(recover(f,{...r,receipt:{...r.receipt,execution_admitted:true}}),code("RECEIPT_CHANGED"));
  await assert.rejects(recover(f,r,async()=>false),code("AUTHORITY"));
});
test("recovery denies mutated Git index metadata",async t=>{
  const f=fixture(t),r=await prepare(f),path=join(r.directory,".git","index");
  const bytes=readFileSync(path);bytes[bytes.length-1]^=1;
  chmodSync(path,0o600);writeFileSync(path,bytes);chmodSync(path,0o400);
  await assert.rejects(recover(f,r),{code:"SLOP_CASH_ROOT_GIT_METADATA"});
});

test("bounded harmless Git read binds actual verified checkout bytes and recovers retained result",async t=>{
  const f=fixture(t),r=await prepare(f);
  const expected=f.headFiles.find(file=>file.path===proof);
  assert(expected);
  // The executable and argv are fixed by this synthetic test, not by the repo.
  // This is local Git inspection, not a qualified Linux supervisor or Lean run.
  const command=["--no-pager","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",
    "-C",r.directory,"cat-file","blob","HEAD:"+proof];
  const output=execFileSync("git",command,{timeout:5000,maxBuffer:65536,env:{
    PATH:process.env.PATH??"/usr/bin:/bin",HOME:f.dir,GIT_CONFIG_NOSYSTEM:"1",
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_OPTIONAL_LOCKS:"0",GIT_NO_REPLACE_OBJECTS:"1"}});
  assert.equal(output.length,expected.bytes);assert.equal(hex(output),expected.sha256);
  const body={schema:"spawn.slop-cash.local-repository-read.v1",source_receipt_sha256:r.receipt.source_receipt_sha256,
    candidate_sha256:H(r.candidate),head:r.candidate.head,tree:r.candidate.tree,
    command:["git","--no-pager","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false","-C","<verified-checkout>",
      "cat-file","blob","HEAD:"+proof],timeout_ms:5000,max_output_bytes:65536,exit_code:0,
    output_sha256:h(output),output_bytes:output.length,proof_verdict:null,execution_admitted:false};
  const receipt={...body,receipt_sha256:H(body)};
  const outputPath=join(f.dest,"local-read.bin"),receiptPath=join(f.dest,"local-read.json");
  writeFileSync(outputPath,output,{mode:0o600,flag:"wx"});
  writeFileSync(receiptPath,canonical(receipt),{mode:0o600,flag:"wx"});
  rmSync(f.input,{recursive:true,force:true});
  assert.deepEqual(await recover(f,r),r);
  const original=JSON.parse(readFileSync(receiptPath,"utf8"));
  assert.deepEqual(original,receipt);assert.equal(h(readFileSync(outputPath)),original.output_sha256);
  assert.equal(H(body),original.receipt_sha256);
  assert.equal(original.execution_admitted,false);assert.equal(original.proof_verdict,null);
});
