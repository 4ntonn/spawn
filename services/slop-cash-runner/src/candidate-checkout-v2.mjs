import { open } from "node:fs/promises";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import { sha256 } from "./git-object.ts";
import { runnerAssert as assert } from "./runner-contracts.ts";
import { openGitInput } from "./git-input-directory.ts";
import { gitIndex, readRegular } from "./git-checkout-files.ts";
import { addLeaf, directoryAt, emptyDirectory, installGit, physicalEntryCount, readCheckout, writeCheckout } from "./git-checkout-layout.ts";
import { createPreparedSourceStage, descriptorPath, directoryFlags, openPreparedCheckout, sameInode } from "./source-stage.ts";
import { candidateCheckoutObjects, parseCandidateSourceSelection, verifyCandidateSource } from "./candidate-source-v2.mjs";

const kinds=["blob","commit","tree"];
const check=(value,code)=>assert(value,"SLOP_CASH_CANDIDATE_"+code);
const digest=value=>"sha256:"+sha256(canonical(value));
const config=Buffer.from("[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tsymlinks = true\n");
function guard(signal){return AbortSignal.any([signal,AbortSignal.timeout(900000)]);}
async function authorized(authorize,selection,action,signal){
  signal.throwIfAborted();check(typeof authorize==="function","AUTHORITY");
  check(await authorize(selection,action,signal)===true,"AUTHORITY");signal.throwIfAborted();
}
function layoutFor(source){
  const layout=emptyDirectory();
  for(const path of source.directories)directoryAt(layout,path);
  for(const file of source.files)addLeaf(layout,file.path,{kind:"tracked",file,body:{sourcePath:file.path}});
  const index=gitIndex([...source.files.map(f=>({path:f.path,mode:f.mode,oid:f.git_blob_sha})),
    ...source.gitlinks.map(f=>({path:f.path,mode:"160000",oid:f.commit}))],8*1024*1024);
  installGit(layout,new Map([
    ["HEAD",Buffer.from(source.selection.head.commit+"\n")],
    ["shallow",Buffer.from(source.selection.base.commit+"\n")],
    ["config",config],["index",index],
  ]),candidateCheckoutObjects(source));
  check(physicalEntryCount(layout)<=131072,"CHECKOUT_LIMIT");
  return layout;
}
function receiptFor(source,readback){
  check(readback&&digest(readback.files)===digest(source.files)&&
    digest(readback.inventory)===source.evidence.object_inventory_sha256,"READBACK");
  const {selection:s,evidence:e}=source;
  const body={version:"spawn.slop-cash.candidate-checkout-receipt.v2",selection_sha256:e.selection_sha256,
    source_evidence_sha256:e.evidence_sha256,base_commit:s.base.commit,head_commit:s.head.commit,
    head_tree:s.head.tree,files_sha256:s.head.files_sha256,object_inventory_sha256:e.object_inventory_sha256,
    index_sha256:"sha256:"+readback.index_sha256,config_sha256:"sha256:"+readback.config_sha256,
    file_count:e.file_count,object_count:e.object_count,dependency_closure_verified:false,execution_admitted:false};
  return Object.freeze({...body,source_receipt_sha256:digest(body)});
}
function result(directory,source,receipt){
  const s=source.selection;
  const candidate=Object.freeze({repository:s.repository,repository_id:s.repository_id,base:s.base.commit,
    head:s.head.commit,tree:s.head.tree,source_receipt_sha256:receipt.source_receipt_sha256,
    files_sha256:s.head.files_sha256,statement_sha256:s.statement_sha256,imports_sha256:s.imports_sha256,
    axiom_policy_sha256:s.axiom_policy_sha256,attribution_sha256:s.attribution_sha256,
    claim_strength:s.claim_strength,claim_kind:s.claim_kind});
  return Object.freeze({directory,receipt,candidate});
}

/** Installed private input only. Each raw object is selected by its verified Git
 * identity; the directory must contain exactly the two snapshots' closure. */
async function readInput(selection,inputDirectory,signal){
  const input=await openGitInput(inputDirectory,signal,"dependency");
  try{
    await input.names(input.root,kinds);
    const folders=new Map();for(const kind of kinds)folders.set(kind,await input.child(input.root,kind));
    const source=await verifyCandidateSource(selection,(kind,id,maximum)=>input.read(folders.get(kind),id,maximum),signal);
    for(const kind of kinds)await input.names(folders.get(kind),source.objectInventory.filter(o=>o.type===kind).map(o=>o.oid));
    await input.finish();return source;
  }finally{await input.close();}
}

/** No execution, source publication to other principals, or payer mutation. */
export async function materializeCandidateCheckout({selection:raw,inputDirectory,destinationParent,authorize,signal:inputSignal}){
  const signal=guard(inputSignal),selection=parseCandidateSourceSelection(raw);
  await authorized(authorize,selection,"prepare",signal);
  const source=await readInput(selection,inputDirectory,signal),layout=layoutFor(source);
  const stage=await createPreparedSourceStage(destinationParent,".slop-root-git-",signal);
  let published=false;
  try{
    await writeCheckout(stage.root,layout,{source},signal);
    const readback=await readCheckout(stage.root.handle,layout,signal);
    const receipt=receiptFor(source,readback.results.get(""));
    await authorized(authorize,selection,"prepare",signal);
    await readback.recheck();
    const directory=await stage.publish();published=true;
    await authorized(authorize,selection,"read",signal);
    return result(directory,source,receipt);
  }finally{await stage.close(published);}
}

async function privateDirectory(parent,name){
  const handle=await open(join(descriptorPath(parent),name),directoryFlags);
  try{
    const stat=await handle.stat({bigint:true});
    check(stat.isDirectory()&&stat.uid===BigInt(process.getuid())&&(stat.mode&0o7777n)===0o500n,"CHECKOUT_DIRECTORY");
    return handle;
  }catch(error){await handle.close();throw error;}
}
async function readLoose(objects,type,id,maximum,signal){
  const prefix=await privateDirectory(objects,id.slice(0,2));
  try{
    const maxInflated=maximum+64;
    const compressed=await readRegular(join(descriptorPath(prefix),id.slice(2)),0o400,maxInflated+Math.ceil(maxInflated/8)+1024,signal);
    const decoded=inflateSync(compressed,{info:true,maxOutputLength:maxInflated});
    check(decoded.engine.bytesWritten===compressed.length,"LOOSE_OBJECT");
    const nul=decoded.buffer.indexOf(0);
    check(nul>0&&nul<=63,"LOOSE_OBJECT");
    const body=decoded.buffer.subarray(nul+1);
    check(body.length<=maximum&&decoded.buffer.subarray(0,nul).equals(Buffer.from(type+" "+body.length)),"LOOSE_OBJECT");
    return body;
  }finally{await prefix.close();}
}

/** Rebuild the candidate from its retained loose objects and verify every
 * worktree byte, index and metadata entry. Original input may be offline. */
export async function recoverCandidateCheckout({selection:raw,checkoutRoot,expectedReceipt,authorize,signal:inputSignal}){
  const signal=guard(inputSignal),selection=parseCandidateSourceSelection(raw);
  const expected=structuredClone(expectedReceipt);
  await authorized(authorize,selection,"read",signal);
  const checkout=await openPreparedCheckout(checkoutRoot);
  try{
    const git=await privateDirectory(checkout.handle,".git");
    let source;
    try{
      const objects=await privateDirectory(git,"objects");
      try{source=await verifyCandidateSource(selection,(type,id,maximum)=>readLoose(objects,type,id,maximum,signal),signal);}
      finally{await objects.close();}
    }finally{await git.close();}
    const readback=await readCheckout(checkout.handle,layoutFor(source),signal);
    const receipt=receiptFor(source,readback.results.get(""));
    check(canonical(expected)===canonical(receipt),"RECEIPT_CHANGED");
    await authorized(authorize,selection,"read",signal);
    await readback.recheck();
    const current=await openPreparedCheckout(checkoutRoot);
    try{check(sameInode(checkout.stat,current.stat),"CHECKOUT_CHANGED");}
    finally{await current.handle.close();}
    signal.throwIfAborted();
    return result(checkoutRoot,source,receipt);
  }finally{await checkout.handle.close();}
}
