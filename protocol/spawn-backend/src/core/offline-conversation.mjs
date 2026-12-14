import { createHash } from 'node:crypto';
import { canonicalJson } from './research-exchange.mjs';

// Local ordinary conversation, deliberately not a research assignment or an
// external-work wire operation. All authority comes from the installed host.
export const CONVERSATION_VERSION = 'spawn.offline-conversation.v1';
export const hash = value => 'sha256:'+createHash('sha256').update(typeof value==='string'?value:canonicalJson(value)).digest('hex');
export const endpointKey = value => canonicalJson([value.project_ref,value.room_ref]);
export const one = (sql,query,...params) => Array.from(sql.exec(query,...params))[0];
export const require = (ok,code='OFFLINE_INVALID') => { if(!ok)throw Error(code); };
const eq = (a,b) => canonicalJson(a)===canonicalJson(b);
const id = x => typeof x==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
const digest = x => typeof x==='string' && /^sha256:[0-9a-f]{64}$/.test(x);
const integer = x => Number.isSafeInteger(x)&&x>=0;
const keys = (x,k) => x && typeof x==='object' && !Array.isArray(x) && Object.keys(x).length===k.length && k.every(v=>Object.hasOwn(x,v));
const endpoint = x => keys(x,['project_ref','room_ref'])&&id(x.project_ref)&&id(x.room_ref);
const referenceKeys = ['version','source','target','actor','thread','original_key','grant','expires_at_ms','original_id','request_sha256'];
const requestKeys = referenceKeys.slice(0,-2).concat(['text','reply_to']);
const clean = (raw, code = 'OFFLINE_INVALID') => { try { return JSON.parse(canonicalJson(raw)); } catch { throw Error(code); } };
function parseJson(raw,code='OFFLINE_CORRUPT'){try{return JSON.parse(raw);}catch{throw Error(code);}}
function leaseId(lease){const orig=lease?.packet?.reference?.original_id;require(digest(orig),'OFFLINE_LEASE_STALE');return orig;}
const originalId = r => hash([CONVERSATION_VERSION,r.source,r.actor,r.original_key]);
function validateRef(r){
  require(keys(r,referenceKeys)&&r.version===CONVERSATION_VERSION&&endpoint(r.source)&&endpoint(r.target)&&!eq(r.source,r.target)&&id(r.actor)&&id(r.thread)&&id(r.original_key)&&keys(r.grant,['ref','epoch'])&&id(r.grant.ref)&&integer(r.grant.epoch)&&r.grant.epoch>0&&integer(r.expires_at_ms)&&r.expires_at_ms>0&&digest(r.original_id)&&digest(r.request_sha256)&&r.original_id===originalId(r));
  return r;
}
// Prose permits U+200B word breaks and script-shaping joiners, as in
// conversation-negotiation's visibleText; other format (bidi override/
// isolate, BOM) and control characters would display differently from the
// text the packet hash binds, so fresh ingress refuses them. That policy is
// not retroactive: a v1 packet retained before it existed must still verify
// exactly as stored (same text, same bound digests, never normalized), or
// status/cancellation/replay of a previously valid original would strand it
// as OFFLINE_CORRUPT. So the retained flag below is internal only -- it is
// never exported, and callers may pass it only for rows already in the
// journal (or an exact replay of one); enqueue/receive re-check the fresh
// policy whenever no such retained row exists, so a new packet cannot ride
// the retained path into authority.
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\u2800\p{Mn}\p{Me}]/gu;
const hasVisibleBody = text => text.replace(BLANK_RENDERING, '').length > 0;
// Unicode's complete subdivision flag sequences are legitimate prose. Partial
// or unrelated tag controls still fail the existing format-character rule.
const subdivisionFlags = /\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}/gu;
const FORBIDDEN_TEXT_CHARS = /(?![\u200B\u200C\u200D])[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
const freshText = text => hasVisibleBody(text) && !FORBIDDEN_TEXT_CHARS.test(text.replace(subdivisionFlags, ''));
function buildPacket(raw,retained=false){
  const request=clean(raw);require(keys(request,requestKeys)&&typeof request.text==='string'&&Buffer.byteLength(request.text)>0&&Buffer.byteLength(request.text)<=8192&&(retained||freshText(request.text))&&(request.reply_to===null||digest(request.reply_to)));
  const {text,reply_to,...metadata}=request;
  const reference=validateRef({...metadata,original_id:originalId(metadata),request_sha256:hash(request)});
  return {reference,text,reply_to};
}
export function conversationPacket(raw){return buildPacket(raw);}
function parsePacket(raw,retained=false){
  const p=clean(raw);require(keys(p,['reference','text','reply_to']));
  const r=validateRef(p.reference),{original_id,request_sha256,...metadata}=r;
  const expected=buildPacket({...metadata,text:p.text,reply_to:p.reply_to},retained);require(eq(p,expected),'OFFLINE_PACKET_CHANGED');return expected;
}
const binding = r => ({original_id:r.original_id,request_sha256:r.request_sha256});
const applied = r => ({...binding(r),status:'APPLIED',receipt_sha256:hash(['conversation-receipt',r])});
const noEffect = (r,authority) => ({...binding(r),status:'ORIGINAL_NO_EFFECT',fence:{kind:'durable_terminal_fence',authority,seal_id:hash(['conversation-fence',authority,r])}});
const unknown = (r,reason='NO_FINAL_EVIDENCE') => ({...binding(r),status:'UNKNOWN',reason});
const inaccessible = r => ({...binding(r),status:'INACCESSIBLE',reason:'CURRENT_AUTHORITY_REQUIRED'});
function checkObservation(raw,r){
  let o;try{o=clean(raw);}catch{throw Error('OFFLINE_OBSERVATION_CHANGED');}
  require(o&&typeof o==='object'&&!Array.isArray(o)&&o.original_id===r.original_id&&o.request_sha256===r.request_sha256,'OFFLINE_OBSERVATION_CHANGED');
  if(o.status==='APPLIED')require(eq(o,applied(r)),'OFFLINE_OBSERVATION_CHANGED');
  else if(o.status==='ORIGINAL_NO_EFFECT')require(eq(o,noEffect(r,'recipient')),'OFFLINE_OBSERVATION_CHANGED');
  else if(o.status==='UNKNOWN')require(['NO_FINAL_EVIDENCE','EFFECT_PENDING','NATIVE_JOURNAL_UNAVAILABLE'].includes(o.reason)&&eq(o,unknown(r,o.reason)),'OFFLINE_OBSERVATION_CHANGED');
  else require(o.status==='INACCESSIBLE'&&eq(o,inaccessible(r)),'OFFLINE_OBSERVATION_CHANGED');return o;
}
const final = state => state==='applied'||state==='no_effect';
// Unresolved originals, exactly as the two partial indexes below state it. A
// query must carry this text verbatim for SQLite to use them, so admission
// and fair selection read the unresolved originals, not the retained packets.
const UNRESOLVED = "state NOT IN ('applied','no_effect')";
function retainedResult(x){
  require(final(x.state)&&x.result!==null,'OFFLINE_CORRUPT');const r=x.p.reference,o=parseJson(x.result);
  if(x.state==='applied')require(eq(o,applied(r))&&x.attempts>0,'OFFLINE_CORRUPT');
  else require(eq(o,noEffect(r,x.attempts===0?'source':'recipient')),'OFFLINE_CORRUPT');
  return o;
}
function retainedObservation(x){
  if(x.observation===null)return null;
  const r=x.p.reference,o=parseJson(x.observation);
  if(x.state==='no_effect'&&x.attempts===0){require(eq(o,noEffect(r,'source')),'OFFLINE_CORRUPT');return o;}
  let checked;try{checked=checkObservation(o,r);}catch{throw Error('OFFLINE_CORRUPT');}
  if(!final(x.state))require(checked.status!=='APPLIED'&&checked.status!=='ORIGINAL_NO_EFFECT','OFFLINE_CORRUPT');
  return checked;
}
export class ConversationJournal {
  constructor(store,authorize,limits={}){
    this.store=store;this.sql=store.sql;this.scope=store.scope;this.ns=endpointKey(this.scope);this.authorize=authorize;require(typeof authorize==='function','OFFLINE_AUTHORITY_REQUIRED');
    this.limit=limits.capacity??32;this.retention=limits.retention??2048;this.leaseMs=limits.leaseMs??30000;this.maxAttempts=limits.maxAttempts??3;
    require(integer(this.limit)&&this.limit>0&&this.limit<=512&&integer(this.retention)&&this.retention>=this.limit&&this.retention<=4096&&integer(this.leaseMs)&&this.leaseMs>0&&this.leaseMs<=300000&&integer(this.maxAttempts)&&this.maxAttempts>0&&this.maxAttempts<=8);
    this.store.pinPolicy('conversation', {capacity:this.limit,retention:this.retention,leaseMs:this.leaseMs,maxAttempts:this.maxAttempts});
    this.sql.exec('CREATE TABLE IF NOT EXISTS offline_conversation_outbox_v1(id TEXT PRIMARY KEY,thread TEXT NOT NULL,packet TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL,due INTEGER NOT NULL,observe_due INTEGER NOT NULL,cancelled INTEGER NOT NULL,result TEXT,observation TEXT)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS offline_conversation_thread_v1 ON offline_conversation_outbox_v1(thread,id)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS offline_conversation_unresolved_v1 ON offline_conversation_outbox_v1(state,attempts) WHERE '+UNRESOLVED);
    this.sql.exec('CREATE INDEX IF NOT EXISTS offline_conversation_unresolved_thread_v1 ON offline_conversation_outbox_v1(thread,id) WHERE '+UNRESOLVED);
    this.sql.exec('CREATE TABLE IF NOT EXISTS offline_conversation_inbox_v1(id TEXT PRIMARY KEY,ref TEXT NOT NULL,packet TEXT,result TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS offline_conversation_seal_requests_v1(id TEXT PRIMARY KEY,ref TEXT NOT NULL)');
  }
  gate(action,subject,ref){require(this.authorize(action,subject,ref)===true,'OFFLINE_NOT_AUTHORIZED');}
  out(id){const r=one(this.sql,'SELECT * FROM offline_conversation_outbox_v1 WHERE id=?',id);require(r,'OFFLINE_NOT_AUTHORIZED');let p;try{p=parsePacket(parseJson(r.packet),true);}catch{throw Error('OFFLINE_CORRUPT');}require(p.reference.original_id===id&&eq(p.reference.source,this.scope),'OFFLINE_CORRUPT');return {...r,p};}
  inbox(ref){const r=one(this.sql,'SELECT * FROM offline_conversation_inbox_v1 WHERE id=?',ref.original_id);if(!r)return null;require(eq(parseJson(r.ref),ref),'OFFLINE_ORIGINAL_CONFLICT');const o=checkObservation(parseJson(r.result),ref);if(o.status==='APPLIED'){let p;try{p=parsePacket(parseJson(r.packet),true);}catch{throw Error('OFFLINE_CORRUPT');}require(r.packet!==null&&eq(p.reference,ref),'OFFLINE_CORRUPT');}else require(o.status==='ORIGINAL_NO_EFFECT'&&r.packet===null,'OFFLINE_CORRUPT');return {...r,o};}
  /** One statement, so the three counts share one snapshot. `retained` is a
   * bare count(*), which SQLite takes from the primary-key index without
   * opening a row; the journal never holds more than `retention` originals. */
  capacity(){return one(this.sql,"SELECT (SELECT count(*) FROM offline_conversation_outbox_v1) retained, count(*) unresolved, sum(CASE WHEN state='unknown' OR (attempts>0 AND state='leased') THEN 1 ELSE 0 END) uncertain FROM offline_conversation_outbox_v1 WHERE "+UNRESOLVED);}
  counts(){const c=this.capacity();return {retained:c.retained,unresolved:c.unresolved??0,uncertain:c.uncertain??0,charged:c.unresolved??0,capacity:this.limit,retention:this.retention};}
  enqueue(raw,subject){const p=buildPacket(raw,true),r=p.reference;require(eq(r.source,this.scope));return this.store.atomic(()=>{
    const prior=one(this.sql,'SELECT packet FROM offline_conversation_outbox_v1 WHERE id=?',r.original_id);
    if(prior){let old;try{old=parsePacket(parseJson(prior.packet),true);}catch{throw Error('OFFLINE_CORRUPT');}this.gate('replay',subject,old.reference);require(eq(old,p),'OFFLINE_ORIGINAL_CONFLICT');return binding(r);}require(freshText(p.text));
    this.gate('enqueue',subject,r);const now=this.store.now();require(!this.store.draining()&&r.expires_at_ms>now&&r.expires_at_ms-now<=86400000,'OFFLINE_INTAKE_CLOSED');
    if(p.reply_to!==null){const parent=one(this.sql,'SELECT ref FROM offline_conversation_inbox_v1 WHERE id=?',p.reply_to);require(parent,'OFFLINE_REPLY_PARENT');const before=validateRef(parseJson(parent.ref));require(before.original_id===p.reply_to&&before.thread===r.thread&&eq(before.source,r.target)&&eq(before.target,r.source)&&before.expires_at_ms>now,'OFFLINE_REPLY_PARENT');this.gate('read',subject,before);require(this.inbox(before)?.o.status==='APPLIED','OFFLINE_REPLY_PARENT');}
    const c=this.counts();require(c.unresolved<this.limit&&c.retained<this.retention,'OFFLINE_CAPACITY');
    this.sql.exec('INSERT INTO offline_conversation_outbox_v1 VALUES(?,?,?,?,?,?,?,?,NULL,NULL)',r.original_id,r.thread,canonicalJson(p),'queued',0,now,now,0);this.gate('enqueue',subject,r);return binding(r);
  });}
  receive(raw,subject){const p=parsePacket(raw,true),r=p.reference;require(eq(r.target,this.scope),'OFFLINE_RECIPIENT');return this.store.atomic(()=>{
    const existing=one(this.sql,'SELECT id FROM offline_conversation_inbox_v1 WHERE id=?',r.original_id);
    if(existing){this.gate('receive_replay',subject,r);return this.inbox(r).o;}require(freshText(p.text));
    this.gate('receive',subject,r);require(r.expires_at_ms>this.store.now(),'OFFLINE_EXPIRED');
    if(p.reply_to!==null){const parent=this.out(p.reply_to);const before=parent.p.reference;require(parent.attempts>0&&parent.state!=='no_effect'&&before.thread===r.thread&&eq(before.source,r.target)&&eq(before.target,r.source),'OFFLINE_REPLY_PARENT');if(final(parent.state))require(retainedResult(parent).status==='APPLIED','OFFLINE_REPLY_PARENT');}
    require(one(this.sql,'SELECT count(*) n FROM offline_conversation_inbox_v1').n<this.retention,'OFFLINE_CAPACITY');
    const o=applied(r);this.sql.exec('INSERT INTO offline_conversation_inbox_v1 VALUES(?,?,?,?)',r.original_id,canonicalJson(r),canonicalJson(p),canonicalJson(o));this.gate('receive',subject,r);return o;
  });}
  observe(raw,subject,mode='observe'){
    const r=validateRef(clean(raw));require(eq(r.target,this.scope)&&['observe','seal_if_uncommitted'].includes(mode),'OFFLINE_RECIPIENT');return this.store.atomic(()=>{
      if(this.authorize('observe',subject,r)!==true)return inaccessible(r);
      const prior=this.inbox(r);if(prior)return prior.o;
      if(mode==='observe')return unknown(r);
      if(this.authorize('seal',subject,r)!==true)return inaccessible(r);
      require(one(this.sql,'SELECT count(*) n FROM offline_conversation_inbox_v1').n<this.retention,'OFFLINE_CAPACITY');
      const o=noEffect(r,'recipient');this.sql.exec('INSERT INTO offline_conversation_inbox_v1 VALUES(?,?,NULL,?)',r.original_id,canonicalJson(r),canonicalJson(o));this.gate('seal',subject,r);return o;
    });
  }
  read(id,subject){return this.store.atomic(()=>{const row=one(this.sql,'SELECT ref FROM offline_conversation_inbox_v1 WHERE id=?',id);require(row,'OFFLINE_NOT_AUTHORIZED');const r=validateRef(parseJson(row.ref));this.gate('read',subject,r);const x=this.inbox(r);require(x?.o.status==='APPLIED'&&r.expires_at_ms>this.store.now(),'OFFLINE_NOT_AUTHORIZED');return parsePacket(parseJson(x.packet),true);});}
  status(id,subject){return this.store.atomic(()=>{const x=this.out(id);this.gate('status',subject,x.p.reference);return {state:x.state,attempts:x.attempts,cancelled:!!x.cancelled,observation:retainedObservation(x),result:final(x.state)?retainedResult(x):null};});}
  cancel(id,subject){return this.store.atomic(()=>{const x=this.out(id),r=x.p.reference;this.gate('cancel',subject,r);if(final(x.state))return retainedResult(x);
    if(x.attempts===0){const o=noEffect(r,'source');this.sql.exec("UPDATE offline_conversation_outbox_v1 SET state='no_effect',cancelled=1,result=?,observation=? WHERE id=?",canonicalJson(o),canonicalJson(o),id);return o;}
    const o=unknown(r,'EFFECT_PENDING');this.sql.exec("UPDATE offline_conversation_outbox_v1 SET state='unknown',cancelled=1,observation=?,observe_due=? WHERE id=?",canonicalJson(o),this.store.now(),id);return o;
  });}
  /** One fair bounded thread selection, no unbounded scan. Expired unissued
   * records may retire; any issued original stays charged until final evidence. */
  claim(subject){return this.store.atomic(()=>{
    if(this.store.draining())return null;const now=this.store.now(),x=this.store.fairRow('conversation-send','offline_conversation_outbox_v1',UNRESOLVED+" AND state IN ('queued','leased','unknown') AND cancelled=0 AND due<=?",[now]);if(!x)return null;
    const current=this.out(x.id),r=current.p.reference;
    if(r.expires_at_ms<=now||current.attempts>=this.maxAttempts){
      if(this.authorize('recover',subject,r)!==true)return null;
      if(current.attempts===0){const o=noEffect(r,'source');this.sql.exec("UPDATE offline_conversation_outbox_v1 SET state='no_effect',result=?,observation=? WHERE id=?",canonicalJson(o),canonicalJson(o),x.id);}
      else this.sql.exec("UPDATE offline_conversation_outbox_v1 SET state='unknown',due=?,observation=?,observe_due=? WHERE id=?",Number.MAX_SAFE_INTEGER,canonicalJson(unknown(r,'EFFECT_PENDING')),now,x.id);
      this.gate('recover',subject,r);return null;
    }
    if(this.authorize('dispatch',subject,r)!==true)return null;
    const attempt=current.attempts+1,until=now+this.leaseMs;this.sql.exec("UPDATE offline_conversation_outbox_v1 SET state='leased',attempts=?,due=?,observe_due=? WHERE id=?",attempt,until,now,x.id);this.gate('dispatch',subject,r);return {packet:current.p,attempt,until};
  });}
  assertLease(lease,subject){return this.store.atomic(()=>{const x=this.out(leaseId(lease));require(eq(x.p,lease.packet)&&x.state==='leased'&&!x.cancelled&&x.attempts===lease.attempt&&x.due===lease.until&&lease.until>this.store.now()&&x.p.reference.expires_at_ms>this.store.now()&&!this.store.draining(),'OFFLINE_LEASE_STALE');this.gate('dispatch',subject,x.p.reference);});}
  recordUnknown(lease,subject){return this.store.atomic(()=>{const x=this.out(leaseId(lease));this.gate('recover',subject,x.p.reference);if(eq(x.p,lease.packet)&&x.state==='leased'&&x.attempts===lease.attempt&&x.due===lease.until)this.sql.exec("UPDATE offline_conversation_outbox_v1 SET state='unknown',observation=?,observe_due=? WHERE id=?",canonicalJson(unknown(x.p.reference,'EFFECT_PENDING')),this.store.now(),x.id);});}
  settle(id,raw,subject){return this.store.atomic(()=>{const x=this.out(id),r=x.p.reference;this.gate('settle',subject,r);require(x.attempts>0,'OFFLINE_UNISSUED');const o=checkObservation(raw,r);if(final(x.state)){const retained=retainedResult(x);if(o.status==='APPLIED'||o.status==='ORIGINAL_NO_EFFECT')require(eq(retained,o),'OFFLINE_FINAL_CONFLICT');return retained;}
    if(o.status==='ORIGINAL_NO_EFFECT'){const intent=one(this.sql,'SELECT ref FROM offline_conversation_seal_requests_v1 WHERE id=?',id);require(x.cancelled===1&&intent?.ref===canonicalJson(r),'OFFLINE_SEAL_REQUEST_REQUIRED');}
    if(o.status==='APPLIED'||o.status==='ORIGINAL_NO_EFFECT'){this.sql.exec('UPDATE offline_conversation_outbox_v1 SET state=?,result=?,observation=? WHERE id=?',o.status==='APPLIED'?'applied':'no_effect',canonicalJson(o),canonicalJson(o),id);}
    else this.sql.exec('UPDATE offline_conversation_outbox_v1 SET observation=?,observe_due=? WHERE id=?',canonicalJson(o),this.store.now()+this.leaseMs,id);this.gate('settle',subject,r);return o;
  });}
  nextObservation(subject){return this.store.atomic(()=>{const x=this.store.fairRow('conversation-observe','offline_conversation_outbox_v1',UNRESOLVED+" AND attempts>0 AND observe_due<=?",[this.store.now()]);if(!x)return null;const current=this.out(x.id);if(this.authorize('recover',subject,current.p.reference)!==true)return null;this.sql.exec('UPDATE offline_conversation_outbox_v1 SET observe_due=? WHERE id=?',this.store.now()+this.leaseMs,x.id);return current.p.reference;});}
  recordRecoveryFailure(id,subject){return this.store.atomic(()=>{const x=this.out(id),r=x.p.reference;this.gate('recover',subject,r);if(final(x.state))return retainedResult(x);const o=unknown(r,'NATIVE_JOURNAL_UNAVAILABLE');this.sql.exec('UPDATE offline_conversation_outbox_v1 SET observation=?,observe_due=? WHERE id=?',canonicalJson(o),this.store.now()+this.leaseMs,id);return o;});}
  prepareRecovery(id,subject,mode='observe'){return this.store.atomic(()=>{const x=this.out(id),reference=x.p.reference;this.gate('recover',subject,reference);require(['observe','seal_if_uncommitted'].includes(mode),'OFFLINE_INVALID');if(final(x.state))return {reference,retained:retainedResult(x)};if(mode==='seal_if_uncommitted'){require(x.cancelled===1&&x.attempts>0,'OFFLINE_CANCEL_REQUIRED');this.gate('request_seal',subject,reference);const prior=one(this.sql,'SELECT ref FROM offline_conversation_seal_requests_v1 WHERE id=?',id);if(prior)require(prior.ref===canonicalJson(reference),'OFFLINE_ORIGINAL_CONFLICT');else this.sql.exec('INSERT INTO offline_conversation_seal_requests_v1 VALUES(?,?)',id,canonicalJson(reference));this.gate('request_seal',subject,reference);}return {reference,retained:x.attempts===0?unknown(reference):null};});}
}
