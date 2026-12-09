/** Pure planning for the native review journal. This module grants no authority,
 * reads no files, and dispatches nothing. The Jobs host checks the original
 * signed owner bindings and verified bytes again inside every native effect. */
const VERSION='spawn.private-engineering-review-automation.v1';
export const ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA='spawn.private-engineering-review-proof.v1';
const evidenceKeys=['schema','repository','base_commit','candidate_commit','candidate_tree','assignment_id','assignment_sha256','entry_point','node_version'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const name=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(x);
const raw=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const dig=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const git=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const nat=x=>Number.isSafeInteger(x)&&x>=0;
const keys=(x,ks)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const same=(a,b)=>a&&b&&a.owner_id===b.owner_id&&a.project_id===b.project_id;
const need=(ok,code)=>{if(!ok)throw Error('ENGINEERING_REVIEW_AUTOMATION_'+code)};
const pinKeys=['owner_id','project_id','room_id','room_revision','installation_id','bot_id','client_id','grant_epoch','room_policy_revision'];
const submitted=['submitted','accepted','rejected'];
const ended=['cancelled','abandoned','expired'];
export function isReviewAutomation(p,t){
  try{
    const r=p?.reviewer;
    return !!(keys(p,['version','reviewer','candidate_name','candidate_schema','verdict_name','delivery_ms','release_verdict'])&&p.version===VERSION&&
      keys(r,pinKeys)&&pinKeys.filter(k=>!['room_revision','grant_epoch','room_policy_revision'].includes(k)).every(k=>id(r[k]))&&
      nat(r.room_revision)&&nat(r.grant_epoch)&&r.grant_epoch>0&&nat(r.room_policy_revision)&&same(r,t?.coordinator)&&r.owner_id!==t?.engineering?.owner_id&&
      [t?.coordinator,t?.executor].every(x=>x&&x.installation_id!==r.installation_id&&x.bot_id!==r.bot_id)&&
      name(p.candidate_name)&&p.candidate_schema===ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA&&name(p.verdict_name)&&nat(p.delivery_ms)&&p.delivery_ms>=60000&&p.delivery_ms<=604800000&&
      typeof p.release_verdict==='boolean'&&t?.review_verification?.entry_point&&t?.review_verification?.node_version);
  }catch{
    return false;
  }
}
function denseArtifacts(artifacts){
  if(!Array.isArray(artifacts)||artifacts.length===0||artifacts.length>10)return false;
  const seen=new Set();
  for(let i=0;i<artifacts.length;i++){
    if(!Object.hasOwn(artifacts,i))return false;
    const item=artifacts[i];
    if(!item||typeof item!=='object'||Array.isArray(item)||!id(item.upload_id)||seen.has(item.upload_id))return false;
    seen.add(item.upload_id);
  }
  return true;
}
function selectedPin(a,filename,hash,canonicalJson){
  try{
    const sub=a?.submission,m=sub?.manifest;
    need(submitted.includes(a?.state)&&raw(sub?.manifest_hash)&&m?.version===1&&m.provenance_kind==='external_executor'&&m.job_id===a.assignment_id&&
      m.installation_id===a.installation_id&&m.grant_epoch===a.grant_epoch&&m.lease_generation===a.lease_generation&&hash(canonicalJson(m)).slice(7)===sub.manifest_hash&&
      denseArtifacts(m.artifacts),'FILE');
    const choices=m.artifacts.filter(x=>x.descriptor?.name===filename);
    need(choices.length===1,'FILE');const {upload_id,descriptor:d}=choices[0];
    need(d.media_type==='text/plain'&&raw(d.sha256)&&nat(d.size_bytes)&&d.size_bytes>0&&d.size_bytes<=8192,'FILE');
    return {submission_hash:sub.manifest_hash,upload_id,sha256:'sha256:'+d.sha256,size_bytes:d.size_bytes};
  }catch{
    need(false,'FILE');
  }
}
function matches(a,original,seat){
  try{
    return Boolean(a&&original&&seat&&a.assignment_id===original.assignment_id&&a.assignment_hash===original.assignment_hash&&same(a,seat)&&a.installation_id===seat.installation_id&&a.bot_id===seat.bot_id&&a.grant_epoch===seat.grant_epoch&&a.room_id===seat.room_id);
  }catch{
    return false;
  }
}
export function planAutomaticReview({root,source,selection,reviewAssignment,now,hash,canonicalJson}){
  let t,p;
  try{
    t=root?.terms;p=t?.review_automation;
  }catch{
    need(false,'TERMS');
  }
  if(!p)return {state:'manual'};
  need(nat(now),'CLOCK');
  let rootId,rootState,rootDigest,cleanT,cleanP;
  try{
    rootId=root.id;
    rootState=root.state;
    need(isReviewAutomation(p,t)&&nat(t.expires_at_ms)&&dig(rootId),'TERMS');
    const tJson=canonicalJson(t);
    rootDigest=hash(tJson);
    cleanT=JSON.parse(tJson);
    cleanP=cleanT?.review_automation;
    need(isReviewAutomation(cleanP,cleanT)&&nat(cleanT.expires_at_ms),'TERMS');
  }catch{
    need(false,'TERMS');
  }
  need(rootDigest===rootId,'TERMS');
  if(rootState==='revoked'||now>=cleanT.expires_at_ms)return {state:'stopped'};
  if(rootState!=='dispatched')return {state:'waiting'};
  let rootOriginal,sourceState;
  try{
    rootOriginal=JSON.parse(canonicalJson(root.original));
    need(matches(source,rootOriginal,cleanT.executor),'ORIGINAL');
    sourceState=source.state;
  }catch{
    need(false,'ORIGINAL');
  }
  if(ended.includes(sourceState))return {state:'stopped'};
  if(!submitted.includes(sourceState))return {state:'waiting'};
  const candidate=selectedPin(source,cleanP.candidate_name,hash,canonicalJson);
  const terms={version:'spawn.private-engineering-review.v1',root_id:rootId,source:rootOriginal,candidate,reviewer:cleanP.reviewer,delivery_ms:cleanP.delivery_ms,expires_at_ms:cleanT.expires_at_ms};
  const reviewId=hash(canonicalJson(terms));
  if(!selection){if(now+cleanP.delivery_ms>cleanT.expires_at_ms)return {state:'stopped'};return {state:'action',command:{action:'offer_review',terms}};}
  let selectionState,selectionId,selectionTermsJson,selectionReview;
  try{
    need(typeof selection==='object'&&!Array.isArray(selection),'CONFLICT');
    selectionState=selection.state;
    if(selectionState!=='revoked'){
      selectionId=selection.id;
      const rawSelTerms=selection.terms;
      need(selectionId===reviewId&&rawSelTerms&&typeof rawSelTerms==='object'&&!Array.isArray(rawSelTerms),'CONFLICT');
      selectionTermsJson=canonicalJson(rawSelTerms);
      selectionReview=selection.review;
    }
  }catch{
    need(false,'CONFLICT');
  }
  if(selectionState==='revoked')return {state:'stopped'};
  need(selectionTermsJson===canonicalJson(terms),'CONFLICT');
  if(selectionState==='released')return {state:'complete'};
  if(selectionState==='offered'){if(now+cleanP.delivery_ms>cleanT.expires_at_ms)return {state:'stopped'};return {state:'action',command:{action:'accept_review',review_id:reviewId}};}
  need(selectionState==='reviewing'&&matches(reviewAssignment,selectionReview,cleanP.reviewer),'ORIGINAL');
  if(!cleanP.release_verdict)return {state:'manual'};
  let reviewState;
  try{
    reviewState=reviewAssignment.state;
  }catch{
    need(false,'ORIGINAL');
  }
  if(ended.includes(reviewState))return {state:'stopped'};
  if(!submitted.includes(reviewState))return {state:'waiting'};
  return {state:'action',command:{action:'release_review',review_id:reviewId,pin:selectedPin(reviewAssignment,cleanP.verdict_name,hash,canonicalJson)}};
}
/** Check the exact proof pointer that may cross into the independent reviewer room.
 * Fixed JSON serialization also rejects duplicate keys and ignored bytes. */
export function verifyAutomaticCandidate(text,t,source){
  need(typeof text==='string','EVIDENCE');
  let e;try{e=JSON.parse(text)}catch{throw Error('ENGINEERING_REVIEW_AUTOMATION_EVIDENCE');}
  try{
    need(t&&typeof t==='object'&&source&&typeof source==='object'&&
      typeof t.repository==='string'&&git(t.commit)&&id(source.assignment_id)&&raw(source.assignment_hash)&&
      typeof t.review_verification?.entry_point==='string'&&typeof t.review_verification?.node_version==='string'&&
      keys(e,evidenceKeys)&&text===JSON.stringify(e,evidenceKeys)&&e.schema===ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA&&e.schema===t.review_automation?.candidate_schema&&e.repository===t.repository&&e.base_commit===t.commit&&
      git(e.candidate_commit)&&git(e.candidate_tree)&&e.assignment_id===source.assignment_id&&e.assignment_sha256==='sha256:'+source.assignment_hash&&
      e.entry_point===t.review_verification.entry_point&&e.node_version===t.review_verification.node_version,'EVIDENCE');
  }catch{
    throw Error('ENGINEERING_REVIEW_AUTOMATION_EVIDENCE');
  }
}
