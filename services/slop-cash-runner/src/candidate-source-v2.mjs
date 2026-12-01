import { gitId, sha256 } from "./git-object.ts";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import { closed, runnerAssert as assert } from "./runner-contracts.ts";

export const CANDIDATE_SOURCE_VERSION = "spawn.slop-cash.candidate-source.v2";
export const CANDIDATE_SOURCE_LIMITS = Object.freeze({
  objects: 40002, objectBytes: 8 * 1024 * 1024, totalObjectBytes: 320 * 1024 * 1024,
  entries: 20000, sourceBytes: 256 * 1024 * 1024, commitBytes: 65536,
  changes: 16, changeBytes: 2 * 1024 * 1024, pathBytes: 1024, depth: 64,
});
const limits = CANDIDATE_SOURCE_LIMITS;
const requiredPaths = Object.freeze([
  ".gitmodules", "lake-manifest.json", "lakefile.toml", "lean-toolchain",
  "scripts/arklib-upstream.json", "scripts/lake-locked.sh",
  "scripts/requirements-validation.txt", "scripts/validate.sh",
]);
const digest = v => "sha256:" + sha256(canonical(v));
const oid = v => typeof v === "string" && /^[a-f0-9]{40}$/.test(v) && v.length === 40;
const hash = v => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v) && v.length === 71;
const compare = (a,b) => Buffer.compare(Buffer.from(a),Buffer.from(b));
const decode = b => new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(b);
const check = (ok,code) => assert(ok,"SLOP_CASH_CANDIDATE_"+code);
const verifiedSources = new WeakMap();
const validPath = p => typeof p === "string" && Buffer.byteLength(p) <= limits.pathBytes &&
  p.split("/").length <= limits.depth && p.split("/").every(n=>n && n!=="." && n!==".." &&
    n.toLowerCase()!==".git" && Buffer.byteLength(n)<=255 && !/[\\\u0000-\u001f\u007f]/.test(n));
const proofPath = p => validPath(p) && /^ArkLib\/Research\/ProximityGap\/(?:[A-Za-z0-9_]+\/)*[A-Za-z0-9_]+\.lean$/.test(p);
const ordered = items => items.every((v,i)=>i===0 || compare(items[i-1].path,v.path)<0);
function list(value,min,max,code) {
  check(Array.isArray(value)&&value.length>=min&&value.length<=max&&
    Reflect.ownKeys(value).length===value.length+1,code);
  for(let i=0;i<value.length;i++) {
    const descriptor=Object.getOwnPropertyDescriptor(value,String(i));
    check(descriptor&&"value" in descriptor,code);
  }
  return value;
}
function pin(raw) {
  const p=closed(raw,["commit","tree","commit_sha256","files_sha256"]);
  check(oid(p.commit)&&oid(p.tree)&&hash(p.commit_sha256)&&hash(p.files_sha256),"PIN");
  return {...p};
}
function freeze(value) {
  for(const x of Object.values(value)) if(x!==null&&typeof x==="object") freeze(x);
  return Object.freeze(value);
}
export function parseCandidateSourceSelection(raw) {
  const keys=["version","repository","repository_id","mission_sha256","target_sha256","source_binding_sha256",
    "approval_sha256","checker_policy_sha256","base","head","changes","required_files","statement_sha256",
    "imports_sha256","axiom_policy_sha256","attribution_sha256","claim_strength","claim_kind"];
  const v=closed(raw,keys);
  check(v.version===CANDIDATE_SOURCE_VERSION&&v.repository==="SlopDotCash/proximityprize"&&v.repository_id==="1334780197", "REPOSITORY");
  check(keys.filter(k=>k.endsWith("_sha256")).every(k=>hash(v[k])),"SELECTION");
  const base=pin(v.base),head=pin(v.head);
  check(base.commit!==head.commit&&base.tree!==head.tree,"EMPTY");
  const changes=list(v.changes,1,limits.changes,"CHANGES").map(raw=>{
    const c=closed(raw,["path","before_oid","after_oid","after_sha256","bytes"]);
    check(proofPath(c.path)&&(c.before_oid===null||oid(c.before_oid))&&oid(c.after_oid)&&c.before_oid!==c.after_oid&&
      hash(c.after_sha256)&&Number.isSafeInteger(c.bytes)&&c.bytes>0&&c.bytes<=limits.changeBytes,"CHANGE");
    return {...c};
  });
  check(ordered(changes)&&changes.reduce((n,c)=>n+c.bytes,0)<=limits.changeBytes,"CHANGE_LIMIT");
  const required_files=list(v.required_files,requiredPaths.length,64,"POLICY_FILES").map(raw=>{
    const f=closed(raw,["path","sha256"]);
    check(validPath(f.path)&&hash(f.sha256),"POLICY_FILE");return {...f};
  });
  check(ordered(required_files)&&requiredPaths.every(p=>required_files.some(f=>f.path===p)),"POLICY_FILES");
  check(["conditional","unconditional"].includes(v.claim_strength)&&["proof","counterexample","negative"].includes(v.claim_kind),"CLAIM");
  return freeze({...v,base,head,changes,required_files});
}

function commitFacts(bytes,expected) {
  check("sha256:"+sha256(bytes)===expected.commit_sha256,"COMMIT_DIGEST");
  const end=bytes.indexOf(Buffer.from("\n\n"));
  check(end>0,"COMMIT_HEADER");
  const header=decode(bytes.subarray(0,end)).split("\n");
  check(header[0]==="tree "+expected.tree&&header.filter(l=>l.startsWith("tree ")).length===1,"COMMIT_TREE");
  const parents=[];
  let next=1;
  while(header[next]?.startsWith("parent "))parents.push(header[next++].slice(7));
  check(parents.every(oid)&&new Set(parents).size===parents.length&&
    header.slice(next).every(l=>!l.startsWith("parent "))&&
    header[next]?.startsWith("author ")&&header[next+1]?.startsWith("committer "),"COMMIT_PARENT");
  return parents;
}

function treeEntries(bytes) {
  const out=[],names=new Set();let at=0,previous=null;
  while(at<bytes.length){
    const space=bytes.indexOf(32,at),nul=bytes.indexOf(0,space+1);
    check(space>at&&space-at<=6&&nul>space&&nul+21<=bytes.length,"TREE_FORMAT");
    const mode=decode(bytes.subarray(at,space)),name=decode(bytes.subarray(space+1,nul));
    check(["40000","100644","100755","120000","160000"].includes(mode)&&validPath(name)&&!name.includes("/")&&!names.has(name),"TREE_ENTRY");
    const key=name+(mode==="40000"?"/":"");
    check(previous===null||compare(previous,key)<0,"TREE_ORDER");
    previous=key;names.add(name);
    out.push({mode,name,oid:bytes.subarray(nul+1,nul+21).toString("hex")});at=nul+21;
    check(out.length<=limits.entries,"ENTRY_LIMIT");
  }
  return out;
}

/** The input is a server-installed bounded raw Git-object reader, not a URL,
 * checkout or user-supplied authority. No repository code executes here. */
export async function verifyCandidateSource(raw,readObject,signal) {
  const selection=parseCandidateSourceSelection(raw);
  const objects=new Map();let rawBytes=0;
  async function read(type,id,maximum=limits.objectBytes) {
    signal.throwIfAborted();check(oid(id),"OBJECT_ID");
    const prior=objects.get(id);
    if(prior){check(prior.identity.type===type&&prior.identity.bytes<=maximum,"OBJECT_CONFLICT");return prior.body;}
    check(objects.size<limits.objects&&rawBytes<limits.totalObjectBytes,"OBJECT_LIMIT");
    const bound=Math.min(maximum,limits.totalObjectBytes-rawBytes);
    const value=await readObject(type,id,bound,signal);
    signal.throwIfAborted();
    check(value instanceof Uint8Array&&value.byteLength<=bound,"OBJECT_LIMIT");
    const body=Buffer.from(value);
    check(gitId(type,body)===id,"OBJECT_HASH");
    rawBytes+=body.length;
    objects.set(id,{identity:{oid:id,type,bytes:body.length,sha256:sha256(body)},body});
    return body;
  }
  async function snapshot(p) {
    const files=[],gitlinks=[],directories=[""];let entries=0,total=0;
    const parents=commitFacts(await read("commit",p.commit,limits.commitBytes),p);
    async function visit(tree,prefix,depth){
      signal.throwIfAborted();check(depth<=limits.depth,"TREE_DEPTH");
      const list=treeEntries(await read("tree",tree));
      check(list.length>0,"EMPTY_TREE");
      for(const e of list){
        const path=prefix?prefix+"/"+e.name:e.name;
        check(validPath(path)&&++entries<=limits.entries,"ENTRY_LIMIT");
        if(e.mode==="40000"){directories.push(path);await visit(e.oid,path,depth+1);continue;}
        if(e.mode==="160000"){gitlinks.push({path,commit:e.oid});directories.push(path);continue;}
        const body=await read("blob",e.oid);
        total+=body.length;check(total<=limits.sourceBytes,"SOURCE_LIMIT");
        check(!body.subarray(0,128).toString("utf8").startsWith("version https://git-lfs.github.com/spec/v1"),"LFS");
        files.push({path,mode:e.mode,git_blob_sha:e.oid,sha256:sha256(body),bytes:body.length});
      }
    }
    await visit(p.tree,"",1);
    files.sort((a,b)=>compare(a.path,b.path));gitlinks.sort((a,b)=>compare(a.path,b.path));directories.sort(compare);
    const byPath=new Map(files.map(f=>[f.path,f]));
    const realDirectories=new Set(directories);
    for(const link of gitlinks)realDirectories.delete(link.path);
    for(const f of files.filter(f=>f.mode==="120000")){
      check(f.bytes<=4096,"SYMLINK");
      const target=decode(objects.get(f.git_blob_sha).body),parts=f.path.split("/").slice(0,-1);
      check(target&&!target.startsWith("/")&&!/[\\\u0000-\u001f\u007f]/.test(target),"SYMLINK");
      const names=target.split("/");
      for(let i=0;i<names.length;i++){
        const name=names[i];
        check(name&&name!==".","SYMLINK");
        if(name===".."){check(parts.length>0,"SYMLINK");parts.pop();}else parts.push(name);
        if(i<names.length-1)check(realDirectories.has(parts.join("/")),"SYMLINK");
      }
      const resolved=byPath.get(parts.join("/"));check(resolved&&resolved.mode!=="120000","SYMLINK");
    }
    check(digest({files,gitlinks})===p.files_sha256,"FILES_DIGEST");
    return {files,gitlinks,directories,parents,byPath};
  }
  const base=await snapshot(selection.base),head=await snapshot(selection.head);
  check(head.parents.length===1&&head.parents[0]===selection.base.commit,"HEAD_PARENT");
  check(digest(base.gitlinks)===digest(head.gitlinks),"GITLINK_CHANGED");
  for(const p of selection.required_files){
    const before=base.byPath.get(p.path),after=head.byPath.get(p.path);
    check(before&&after&&before.mode!=="120000"&&"sha256:"+before.sha256===p.sha256&&digest(before)===digest(after),"POLICY_CHANGED");
  }
  const changes=[];
  for(const f of base.files)check(head.byPath.has(f.path),"DELETION");
  for(const f of head.files){
    const before=base.byPath.get(f.path);
    if(before&&digest(before)===digest(f))continue;
    check(proofPath(f.path)&&f.mode==="100644"&&(!before||before.mode==="100644"),"CHANGE_SCOPE");
    const proof=objects.get(f.git_blob_sha).body;
    check(proof.length>0&&!proof.includes(0),"PROOF_ENCODING");
    decode(proof);
    changes.push({path:f.path,before_oid:before?.git_blob_sha??null,after_oid:f.git_blob_sha,after_sha256:"sha256:"+f.sha256,bytes:f.bytes});
  }
  check(digest(changes)===digest(selection.changes),"CHANGE_SELECTION");
  const objectInventory=[...objects.values()].map(o=>o.identity).sort((a,b)=>compare(a.oid,b.oid));
  const body={version:"spawn.slop-cash.candidate-source-evidence.v2",selection_sha256:digest(selection),
    base:selection.base,head:selection.head,changes_sha256:digest(changes),object_inventory_sha256:digest(objectInventory),
    file_count:head.files.length,object_count:objects.size,raw_object_bytes:rawBytes,
    dependency_closure_verified:false,execution_admitted:false};
  const evidence=freeze({...body,evidence_sha256:digest(body)});
  const result=freeze({selection,evidence,files:head.files,gitlinks:head.gitlinks,directories:head.directories,objectInventory,
    readFile(path){const f=head.byPath.get(path);check(f,"FILE_NOT_SELECTED");return Buffer.from(objects.get(f.git_blob_sha).body);}});
  verifiedSources.set(result,objects);
  return result;
}

/** Only a view issued by the verifier can supply the checkout's loose objects. */
export function candidateCheckoutObjects(source) {
  const objects=verifiedSources.get(source);check(objects,"UNVERIFIED");
  return [...objects.values()].map(o=>({identity:{...o.identity},body:{bytes:Buffer.from(o.body)}}));
}
