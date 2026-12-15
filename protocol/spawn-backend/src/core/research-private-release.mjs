/** Server-only, selected text release protocol. No public discovery, model, tool,
 * money or central mailbox port. A deployment must qualify the actual sinks.
 * Local phases must share the existing workspace session/SQL transaction. */
const V='spawn.research.private-release.v1', MAX=512*1024, LIFE=86400000, LEASE=10000, LIMIT=512;
const fail=(ok,code='PRIVATE_RELEASE_DENIED')=>{if(!ok)throw Error(code);};
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,160}$/.test(x);
const dig=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const nat=x=>Number.isSafeInteger(x)&&x>=0;
function readClock(receiver,code='PRIVATE_RELEASE_EXPIRED'){
  const clock=receiver.now;
  fail(typeof clock==='function',code);
  let t;
  try{t=clock.call(receiver);}catch{throw Error(code);}
  fail(nat(t)&&t>0,code);
  return t;
}
const shape=(x,ks)=>{try{return Boolean(x&&typeof x==='object'&&!Array.isArray(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x))&&Reflect.ownKeys(x).length===ks.length&&ks.every(k=>{if(!Object.hasOwn(x,k))return false;const d=Object.getOwnPropertyDescriptor(x,k);return Boolean(d&&'value' in d&&d.enumerable);}));}catch{return false;}};
const addr=x=>{try{return shape(x,['owner_id','project_id','room_id','revision'])&&[x.owner_id,x.project_id,x.room_id].every(id)&&nat(x.revision);}catch{return false;}};
const scope=(a,b)=>a.owner_id===b.owner_id&&a.project_id===b.project_id;
const assign=x=>{try{return shape(x,['agenda_id','question_id','assignment_id'])&&Object.values(x).every(id);}catch{return false;}};
const purposes=['research','review','specialist','verification'];
const fields=['version','selection_id','approval_sha256','record_sha256','source','recipient','assignment','purpose','source_sha256','size_bytes','expires_at_ms'];
const copy=x=>structuredClone(x);
function offerShape(x){try{fail(shape(x,fields)&&x.version===V&&[x.selection_id,x.approval_sha256,x.record_sha256,x.source_sha256].every(dig)&&addr(x.source)&&addr(x.recipient)&&!scope(x.source,x.recipient)&&assign(x.assignment)&&purposes.includes(x.purpose)&&nat(x.size_bytes)&&x.size_bytes>0&&x.size_bytes<=MAX&&nat(x.expires_at_ms),'PRIVATE_RELEASE_OFFER');return copy(x);}catch{throw Error('PRIVATE_RELEASE_OFFER');}}
function same(a,b,hash){try{return hash(a)===hash(b);}catch{return false;}}
const plain=x=>{try{return x!==null&&typeof x==='object'&&!Array.isArray(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x));}catch{return false;}};
function stored(body){let r;try{r=JSON.parse(body);}catch{fail(false,'PRIVATE_RELEASE_CORRUPT');}fail(plain(r),'PRIVATE_RELEASE_CORRUPT');return r;}
function bytes(text,o,hash){fail(typeof text==='string'&&text.length<=MAX&&!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)&&new TextEncoder().encode(text).length===o.size_bytes&&hash(text)===o.source_sha256,'PRIVATE_RELEASE_BYTES');}
function qualify(ports,o,now){fail(nat(now)&&now>0,'PRIVATE_RELEASE_EXPIRED');const q=ports.qualification(o,now);fail(shape(q,['policy_sha256','expires_at_ms'])&&dig(q.policy_sha256)&&nat(q.expires_at_ms)&&q.expires_at_ms>=o.expires_at_ms&&q.expires_at_ms>now,'PRIVATE_RELEASE_UNQUALIFIED');return q.policy_sha256;}
/** Derive the offer from the retained, verified source selection, never a
 * browser-provided text or recipient override. Only the owner sees this offer. */
export function privateReleaseOffer(record){
  let candidate;
  try{
    fail(plain(record),'PRIVATE_RELEASE_OFFER');
    const a=record.approval,p=record.source_pin,s=record.source;
    fail(plain(a)&&plain(p)&&plain(s),'PRIVATE_RELEASE_OFFER');
    candidate={
      version:V,
      selection_id:record.selection_id,
      approval_sha256:record.approval_sha256,
      record_sha256:record.record_sha256,
      source:{...s,revision:p.room_revision},
      recipient:a.recipient,
      assignment:a.assignment,
      purpose:a.purpose,
      source_sha256:p.sha256,
      size_bytes:p.size_bytes,
      expires_at_ms:a.expires_at_ms,
    };
  }catch{
    throw Error('PRIVATE_RELEASE_OFFER');
  }
  return offerShape(candidate);
}

/** A destination-local retained consent and one exact, bounded selected file.
 * ownerPhase and servicePhase are synchronous native fenced transactions;
 * servicePhase independently authenticates the source service AND current
 * destination consent/session/room. Do not take them from a caller. */
export class PrivateResearchDestination {
  constructor(sql,hash,ports,now=Date.now){this.sql=sql;this.hash=hash;this.ports=ports;this.now=now;}
  #init(){this.sql.exec('CREATE TABLE IF NOT EXISTS research_private_received_v1(id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,body TEXT NOT NULL,selected_text TEXT)');}
  #load(o){const id=this.hash(o),row=Array.from(this.sql.exec('SELECT body,selected_text FROM research_private_received_v1 WHERE id=? AND owner=? AND project=?',id,o.recipient.owner_id,o.recipient.project_id))[0];if(!row)return null;const r=stored(row.body);fail(r.offer_sha256===id&&plain(r.offer)&&same(r.offer,o,this.hash)&&dig(r.policy_sha256)&&['accepted','received','revoked','expired'].includes(r.state)&&(r.state==='accepted'?r.received_at_ms===null:r.state==='received'?nat(r.received_at_ms)&&r.received_at_ms>0&&r.permit_sha256!==null:r.received_at_ms===null||(nat(r.received_at_ms)&&r.received_at_ms>0))&&(r.permit_sha256===null?r.issued_at_ms===null&&r.valid_until_ms===null:dig(r.permit_sha256)&&nat(r.issued_at_ms)&&nat(r.valid_until_ms)&&r.valid_until_ms>r.issued_at_ms)&&(r.state==='received')===(typeof row.selected_text==='string'),'PRIVATE_RELEASE_CORRUPT');return {...r,text:row.selected_text};}
  #save(r,text){const {text:_old,...body}=r;this.sql.exec('UPDATE research_private_received_v1 SET body=?,selected_text=? WHERE id=? AND owner=? AND project=?',JSON.stringify(body),text,r.offer_sha256,r.offer.recipient.owner_id,r.offer.recipient.project_id);}
  #fresh(o){const t=readClock(this);fail(o.expires_at_ms>t&&o.expires_at_ms-t<=LIFE,'PRIVATE_RELEASE_EXPIRED');return qualify(this.ports,o,t);}
  #receipt(r){return {offer_sha256:r.offer_sha256,permit_sha256:r.permit_sha256,source_sha256:r.offer.source_sha256,size_bytes:r.offer.size_bytes,received_at_ms:r.received_at_ms};}
  #permit(r){return {offer_sha256:r.offer_sha256,policy_sha256:r.policy_sha256,permit_sha256:r.permit_sha256,issued_at_ms:r.issued_at_ms,valid_until_ms:r.valid_until_ms};}
  // Admission counts only consents that can still hold or receive text. A revoked,
  // purged or never-received expired consent frees its slot; its row is kept for
  // receipt recovery. A row with text, a live consent or an unreadable row counts.
  accept(raw,subject){const o=offerShape(raw);return this.ports.ownerPhase(subject,o.recipient,'accept',()=>{this.#init();const policy_sha256=this.#fresh(o),old=this.#load(o);if(old){fail(old.state==='accepted'||old.state==='received');fail(old.policy_sha256===policy_sha256,'PRIVATE_RELEASE_POLICY_CHANGED');return {offer_sha256:old.offer_sha256,state:old.state};}const t=readClock(this);const n=Array.from(this.sql.exec("SELECT COUNT(*) n FROM research_private_received_v1 WHERE owner=? AND project=? AND NOT (selected_text IS NULL AND CASE WHEN json_valid(body) THEN COALESCE(json_extract(body,'$.state') IN ('revoked','expired') OR (json_extract(body,'$.state')='accepted' AND json_extract(body,'$.offer.expires_at_ms')<=?),0) ELSE 0 END)",o.recipient.owner_id,o.recipient.project_id,t))[0].n;fail(n<LIMIT,'PRIVATE_RELEASE_CAPACITY');const offer_sha256=this.hash(o);const r={offer:o,offer_sha256,policy_sha256,state:'accepted',permit_sha256:null,issued_at_ms:null,valid_until_ms:null,received_at_ms:null};this.sql.exec('INSERT INTO research_private_received_v1 VALUES(?,?,?,?,NULL)',offer_sha256,o.recipient.owner_id,o.recipient.project_id,JSON.stringify(r));return {offer_sha256,state:r.state};});}
  permit(raw,service){const o=offerShape(raw);return this.ports.servicePhase(service,o,'permit',()=>{this.#init();const r=this.#load(o);fail(r?.state==='accepted'&&r.policy_sha256===this.#fresh(o));const t=readClock(this);fail(o.expires_at_ms>t,'PRIVATE_RELEASE_EXPIRED');if(r.permit_sha256!==null&&r.valid_until_ms>t)return this.#permit(r);r.issued_at_ms=t;r.valid_until_ms=Math.min(o.expires_at_ms,t+LEASE);r.permit_sha256=this.hash([V,r.offer_sha256,r.policy_sha256,r.issued_at_ms,r.valid_until_ms]);this.#save(r,null);return this.#permit(r);});}
  receive(raw,permit,text,service){const o=offerShape(raw);return this.ports.servicePhase(service,o,'receive',()=>{this.#init();const r=this.#load(o);fail(r?.state==='accepted'&&r.policy_sha256===this.#fresh(o));const t=readClock(this,'PRIVATE_RELEASE_PERMIT');fail(r.permit_sha256!==null&&same(this.#permit(r),permit,this.hash)&&r.valid_until_ms>t,'PRIVATE_RELEASE_PERMIT');bytes(text,o,this.hash);const received_at_ms=readClock(this,'PRIVATE_RELEASE_PERMIT');fail(received_at_ms>=r.issued_at_ms&&received_at_ms<r.valid_until_ms,'PRIVATE_RELEASE_PERMIT');r.state='received';r.received_at_ms=received_at_ms;this.#save(r,text);return this.#receipt(r);});}
  // Receipt-only reconciliation is separate from a fresh byte release and may
  // succeed after expiry/revocation; the service must still own this original.
  observe(raw,service){const o=offerShape(raw);return this.ports.servicePhase(service,o,'observe',()=>{this.#init();const r=this.#load(o);return r&&r.received_at_ms!==null?this.#receipt(r):null;});}
  read(raw,subject){const o=offerShape(raw);return this.ports.ownerPhase(subject,o.recipient,'read',()=>{this.#init();const r=this.#load(o);fail(r?.state==='received'&&r.policy_sha256===this.#fresh(o));bytes(r.text,o,this.hash);return r.text;});}
  revoke(raw,subject){const o=offerShape(raw);return this.ports.ownerPhase(subject,o.recipient,'revoke',()=>{this.#init();const r=this.#load(o);fail(r);r.state='revoked';this.#save(r,null);return {offer_sha256:r.offer_sha256,state:'revoked'};});}
  // Logical expiry denies reads immediately. The production host must run a
  // bounded cleanup schedule and qualify actual physical storage retention.
  purge(address,subject){fail(addr(address));return this.ports.ownerPhase(subject,address,'purge',()=>{this.#init();const t=readClock(this);const rows=Array.from(this.sql.exec("SELECT id,body FROM research_private_received_v1 WHERE owner=? AND project=? AND json_extract(body,'$.offer.recipient.room_id')=? AND selected_text IS NOT NULL AND json_extract(body,'$.offer.expires_at_ms')<=? LIMIT 32",address.owner_id,address.project_id,address.room_id,t));for(const row of rows){const r=stored(row.body);fail(dig(r.offer_sha256)&&r.offer_sha256===row.id&&plain(r.offer)&&plain(r.offer.recipient)&&r.offer.recipient.owner_id===address.owner_id&&r.offer.recipient.project_id===address.project_id&&r.offer.recipient.room_id===address.room_id,'PRIVATE_RELEASE_CORRUPT');r.state='expired';this.#save(r,null);}return {purged:rows.length};});}
}

/** Source issues once inside current native selection authority. A lost send
 * is reconciled by an independent destination receipt read; never auto-resend
 * private text. An issued original may remain unknown indefinitely. */
export class PrivateResearchSource {
  constructor(sql,hash,ports,now=Date.now){this.sql=sql;this.hash=hash;this.ports=ports;this.now=now;}
  #init(){this.sql.exec('CREATE TABLE IF NOT EXISTS research_private_issued_v1(id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,body TEXT NOT NULL)');}
  #load(o){const row=Array.from(this.sql.exec('SELECT body FROM research_private_issued_v1 WHERE id=? AND owner=? AND project=?',this.hash(o),o.source.owner_id,o.source.project_id))[0];if(!row)return null;const r=stored(row.body);fail(plain(r.offer)&&same(r.offer,o,this.hash)&&r.offer_sha256===this.hash(o)&&plain(r.permit)&&dig(r.permit.permit_sha256)&&nat(r.permit.issued_at_ms)&&nat(r.permit.valid_until_ms)&&(r.state==='issued_unknown'||r.state==='recorded'),'PRIVATE_RELEASE_CORRUPT');return r;}
  #status(r){return {offer_sha256:r.offer_sha256,state:r.state,receipt:r.receipt};}
  status(raw,subject){const o=offerShape(raw);return this.ports.ownerPhase(subject,o.source,'status',()=>{this.#init();const r=this.#load(o);return r?this.#status(r):null;});}
  async reconcile(raw,subject){const o=offerShape(raw),prior=this.status(o,subject);fail(prior);if(prior.state==='recorded')return prior;let observed;try{observed=await this.ports.remote.observe(o);}catch{return prior;}if(!observed)return prior;return this.ports.ownerPhase(subject,o.source,'status',()=>{this.#init();const r=this.#load(o);fail(r);fail(shape(observed,['offer_sha256','permit_sha256','source_sha256','size_bytes','received_at_ms'])&&observed.offer_sha256===r.offer_sha256&&observed.permit_sha256===r.permit.permit_sha256&&observed.source_sha256===o.source_sha256&&observed.size_bytes===o.size_bytes&&nat(observed.received_at_ms)&&observed.received_at_ms>=r.permit.issued_at_ms&&observed.received_at_ms<r.permit.valid_until_ms,'PRIVATE_RELEASE_RECEIPT');if(r.receipt)fail(same(r.receipt,observed,this.hash),'PRIVATE_RELEASE_RECEIPT');r.state='recorded';r.receipt=copy(observed);this.sql.exec('UPDATE research_private_issued_v1 SET body=? WHERE id=? AND owner=? AND project=?',JSON.stringify(r),r.offer_sha256,o.source.owner_id,o.source.project_id);return this.#status(r);});}
  async send(raw,subject){const o=offerShape(raw);if(this.status(o,subject))return this.reconcile(o,subject);
    // First check the source before even contacting the selected destination.
    this.ports.selectionPhase(subject,o,record=>{fail(same(privateReleaseOffer(record),o,this.hash));qualify(this.ports,o,readClock(this));});
    const permit=await this.ports.remote.permit(o);
    const issued=this.ports.selectionPhase(subject,o,(record,text)=>{
      this.#init();if(this.#load(o))return null;
      fail(same(privateReleaseOffer(record),o,this.hash));const t=readClock(this),policy_sha256=qualify(this.ports,o,t);
      fail(o.expires_at_ms>t&&shape(permit,['offer_sha256','policy_sha256','permit_sha256','issued_at_ms','valid_until_ms'])&&permit.offer_sha256===this.hash(o)&&permit.policy_sha256===policy_sha256&&nat(permit.issued_at_ms)&&nat(permit.valid_until_ms)&&permit.issued_at_ms<=t&&t<permit.valid_until_ms&&permit.valid_until_ms-permit.issued_at_ms<=LEASE&&permit.valid_until_ms<=o.expires_at_ms&&permit.permit_sha256===this.hash([V,permit.offer_sha256,policy_sha256,permit.issued_at_ms,permit.valid_until_ms]),'PRIVATE_RELEASE_PERMIT');bytes(text,o,this.hash);
      // Admission counts issued originals whose delivery is still unknown. A
      // recorded original has its destination receipt and frees its slot; its
      // row stays so a repeat send returns that receipt. An unreadable row counts.
      const count=Array.from(this.sql.exec("SELECT COUNT(*) n FROM research_private_issued_v1 WHERE owner=? AND project=? AND NOT (CASE WHEN json_valid(body) THEN COALESCE(json_extract(body,'$.state')='recorded',0) ELSE 0 END)",o.source.owner_id,o.source.project_id))[0].n;fail(count<LIMIT,'PRIVATE_RELEASE_CAPACITY');
      const r={offer:o,offer_sha256:this.hash(o),permit:copy(permit),state:'issued_unknown',receipt:null};this.sql.exec('INSERT INTO research_private_issued_v1 VALUES(?,?,?,?)',r.offer_sha256,o.source.owner_id,o.source.project_id,JSON.stringify(r));return {text};
    });
    if(!issued)return this.reconcile(o,subject);
    // Issuance already committed; never claim a rollback can recall a send.
    try{await this.ports.remote.receive(o,permit,issued.text);}catch{/* unknown */}
    return this.reconcile(o,subject);
  }
}
