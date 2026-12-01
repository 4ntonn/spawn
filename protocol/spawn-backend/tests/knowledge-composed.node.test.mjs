import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readReleaseCatalog, makeReleasePreviewRequest, readReleasePreview } from '../../src/features/rooms/knowledgeReleasePreview.ts';
import { coordinateKnowledgeFork } from '../src/backroom-privacy/knowledge-fork-coordinator.ts';
import { initialRecipientState, applyRecipientCommand, recipientLocalReuse } from '../src/backroom-privacy/knowledge-recipient-lifecycle.ts';
import { deliverCorrection, mapCorrection, correctionFenceAllows } from '../src/backroom-privacy/knowledge-correction-delivery.ts';

const bytes = value => Buffer.from(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest('hex');
const keys = () => generateKeyPairSync('ed25519');
const signature = (key, value) => sign(null, bytes(value), key.privateKey).toString('hex');
const authentic = (key, value, sig) => verify(null, bytes(value), key.publicKey, Buffer.from(sig, 'hex'));
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const refused = {state:'refused', reason:'not_authorized'};

// Reference host only. No native grant, funding, portable Rings signature or live transport.
test('compose exact preview, inactive fork, recipient acceptance, new-task reuse and corrected retrieval across two persistent stores', async t => {
  const dir = mkdtempSync(join(tmpdir(),'s3-compose-'));
  const donor = keys(), recipient = keys(), critic = keys();
  const procedure = bytes({rule:'suffix',suffix:'.secret'}), workflow = bytes({steps:['check','review']});
  const src = {ownerId:'donor-owner',projectId:'donor-project',roomId:'donor-room',roomRevision:1,workflow:{libraryId:'saved-workflow',definitionHash:'sha256:'+hash(workflow)}};
  const dest = {ownerId:'recipient-owner',projectId:'recipient-project'};
  const now = 1000, expiry = 100000;
  const objects = [{selectionId:'knowledge',sha256:hash(procedure),bytes:procedure.length},{selectionId:'workflow',sha256:hash(workflow),bytes:workflow.length}];
  const run = (data, recipe, files) => {const r=JSON.parse(Buffer.from(data).toString('utf8'));assert.deepEqual(JSON.parse(Buffer.from(recipe).toString('utf8')).steps,['check','review']);assert.equal(r.rule,'suffix');return files.filter(f=>f.endsWith(r.suffix));};
  assert.deepEqual(run(procedure,workflow,['source.ts','source.secret']),['source.secret']);
  const donorAcceptance={owner:src.ownerId,project:src.projectId,room:src.roomId,candidate:hash(procedure),workflow:hash(workflow),decision:'accepted'};
  const donorAcceptanceSig=signature(donor,donorAcceptance);
  const catalog = readReleaseCatalog({source:src,catalogId:'catalog-1',expiresAt:expiry,offers:[{offerId:'offer-1',recipient:{...dest,label:'Recipient'},mode:'accepted_knowledge',purpose:'derive',items:objects.map(o=>({selectionId:o.selectionId,kind:o.selectionId,label:o.selectionId,revision:'1',bindingDigest:o.sha256,dependencies:o.selectionId==='knowledge'?['workflow']:[],...(o.selectionId==='workflow'?{libraryId:'saved-workflow',definitionHash:'sha256:'+o.sha256}:{})}))}]},src,now);
  const selection=makeReleasePreviewRequest(catalog,'offer-1',['workflow','knowledge'],now);
  const manifest={releaseId:'release-1',selection,objects,acceptanceDigest:hash(bytes(donorAcceptance)),childState:'inactive',expiresAt:expiry};
  const releaseSig=signature(donor,manifest), manifestSha256=hash(bytes(manifest));
  const preview=readReleasePreview({request:selection,manifestSha256,expiresAt:expiry,state:'preview_only',childState:'inactive'},selection,now,expiry);
  const request={releaseId:manifest.releaseId,manifestSha256:preview.manifestSha256};
  const grant={recipient:dest,request,scope:'import_context_only',payer:'fresh-recipient-payer'};
  const grantSig=signature(recipient,grant);
  const pin={releaseDigest:manifestSha256,revisionDigest:hash(procedure)}, workflowPin={releaseDigest:manifestSha256,revisionDigest:hash(workflow)};
  const pins=[pin,workflowPin].sort((a,b)=>a.revisionDigest<b.revisionDigest?-1:1);
  let a,b,loseFork=true,loseAccept=true,loseCorrection=true,revoked=false,remoteAvailable=true;
  const open=()=>{
    a=new DatabaseSync(join(dir,'donor.db'));b=new DatabaseSync(join(dir,'recipient.db'));
    a.exec('CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT NOT NULL); CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY,data BLOB NOT NULL)');
    b.exec('CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT NOT NULL); CREATE TABLE IF NOT EXISTS staged(id TEXT PRIMARY KEY,data BLOB NOT NULL); CREATE TABLE IF NOT EXISTS originals(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,receipt TEXT NOT NULL)');
  };
  const read=(db,k)=>{const r=db.prepare('SELECT v FROM kv WHERE k=?').get(k);return r?JSON.parse(r.v):null;};
  const put=(db,k,v)=>db.prepare('INSERT INTO kv VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k,JSON.stringify(v));
  const reopen=()=>{a.close();b.close();open();};
  const tx=(db,fn)=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  open();t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true});});
  put(a,'manifest',manifest);put(a,'releaseSig',releaseSig);put(a,'donorAcceptance',{receipt:donorAcceptance,sig:donorAcceptanceSig});put(b,'grant',{grant,sig:grantSig});put(a,'parent',{revision:1,credentials:'DO-NOT-COPY',payer:'donor-payer',activeJob:'donor-job'});
  a.prepare('INSERT INTO objects VALUES(?,?)').run('knowledge',procedure);a.prepare('INSERT INTO objects VALUES(?,?)').run('workflow',workflow);
  // Parent changes after release; immutable selected object rows remain unchanged.
  put(a,'parent',{revision:2,credentials:'NEW-SECRET',payer:'donor-payer',activeJob:'donor-job'});
  const permitted=(scope,req)=>{const accepted=read(a,'donorAcceptance'),released=read(a,'manifest'),g=read(b,'grant');return !revoked&&equal(scope,dest)&&equal(req,request)&&authentic(donor,released,read(a,'releaseSig'))&&hash(bytes(released))===req.manifestSha256&&authentic(donor,accepted.receipt,accepted.sig)&&hash(bytes(accepted.receipt))===released.acceptanceDigest&&authentic(recipient,g.grant,g.sig)&&equal(g.grant.request,req)&&equal(g.grant.recipient,scope);};
  const current=r=>permitted(r.recipient,request)&&equal(read(b,'reservation'),r);
  const forkPort={async reserveOrRead(scope,req){
    if(!permitted(scope,req))return refused;
    return tx(b,()=>{const original=read(b,'fork');if(original)return original;let r=read(b,'reservation');if(!r){r={operationId:randomUUID(),recipient:scope,...req,fence:'1',objects};put(b,'reservation',r);put(b,'fresh-child',{id:randomUUID(),custody:randomUUID(),payer:grant.payer,active:false});}return {state:'reserved',reservation:r};});
  },async readSelected(r,o){return current(r)?{state:'available',bytes:new Uint8Array(a.prepare('SELECT data FROM objects WHERE id=?').get(o.selectionId).data)}:{state:'refused'};},
  async stageSelected(r,o,data){if(!current(r))return 'refused';assert.equal(hash(data),o.sha256);b.prepare('INSERT OR IGNORE INTO staged VALUES(?,?)').run(o.selectionId,data);return 'staged';},
  async commitInactive(r){if(!current(r))return refused;const reply=tx(b,()=>{for(const o of objects)assert.equal(hash(b.prepare('SELECT data FROM staged WHERE id=?').get(o.selectionId).data),o.sha256);const prior=read(b,'fork');if(prior)return prior;const child=read(b,'fresh-child');const result={state:'ready',operationId:r.operationId,childId:child.id,active:false};put(b,'state',initialRecipientState(pin.revisionDigest,pins));put(b,'fork',result);return result;});if(loseFork){loseFork=false;throw Error('lost fork ack');}return reply;},async refuseInvalid(){return {state:'refused',reason:'invalid_selection'};}};
  assert.deepEqual(await coordinateKnowledgeFork(forkPort,dest,request),{state:'pending'});reopen();
  const ready=await coordinateKnowledgeFork(forkPort,dest,request);assert.equal(ready.state,'ready');assert.equal(ready.active,false);assert.deepEqual(await coordinateKnowledgeFork(forkPort,dest,request),ready);
  assert.deepEqual(await coordinateKnowledgeFork(forkPort,{...dest,ownerId:'other'},request),refused);
  assert.deepEqual(await coordinateKnowledgeFork(forkPort,dest,{...request,manifestSha256:hash('changed')}),refused);
  const child=read(b,'fresh-child');assert.equal(child.payer,'fresh-recipient-payer');assert.equal(child.active,false);assert.ok(!JSON.stringify(child).includes('donor-payer'));assert.ok(!JSON.stringify(child).includes('credentials'));assert.equal(b.prepare('SELECT count(*) n FROM staged').get().n,2);
  const scope={...dest,childId:ready.childId}, candidate=pin.revisionDigest, revision=hash('recipient-r1');
  const review={kind:'review',id:'review-1',review:{candidate,predecessor:null,epoch:0,sources:pins,reviewReceipt:hash('review'),verdict:'supports'}};
  const accept={kind:'accept',id:'accept-1',candidate,predecessor:null,epoch:0,reviewReceipt:review.review.reviewReceipt,revision,acceptanceReceipt:hash('accept'),authorityReceipt:hash('recipient-authority')};
  const apply=async (command,proof,inTransaction=false)=>applyRecipientCommand({async transact(s,c,k,fingerprint,step){
    if(revoked||!equal(s,scope)||!authentic(c.kind==='review'?critic:c.kind==='accept'?recipient:donor,{scope:s,command:c},proof))return refused;
    const transition=()=>{const old=b.prepare('SELECT * FROM originals WHERE id=?').get(k);if(old)return old.fingerprint===hash(fingerprint)?JSON.parse(old.receipt):{state:'refused',reason:'changed_request'};const {next,reply}=step(read(b,'state'));put(b,'state',next);b.prepare('INSERT INTO originals VALUES(?,?,?)').run(k,hash(fingerprint),JSON.stringify(reply));return reply;};
    const reply=inTransaction?transition():tx(b,transition);if(c.kind==='accept'&&loseAccept){loseAccept=false;throw Error('lost acceptance ack');}return reply;
  }},scope,command);
  const proof=(key,command)=>signature(key,{scope,command});
  assert.equal((await apply(review,proof(critic,review))).state,'reviewed');assert.equal(recipientLocalReuse(read(b,'state')),null);
  assert.deepEqual(await apply(accept,proof(critic,accept)),refused);await assert.rejects(apply(accept,proof(recipient,accept)),/lost acceptance ack/);reopen();
  assert.deepEqual(await apply(accept,proof(recipient,accept)),{state:'accepted',revision});
  const originalReceipt=b.prepare('SELECT receipt FROM originals WHERE id=?').get('accept:accept-1').receipt;
  const fence=()=>({scope,candidate,epoch:read(b,'state').epoch,sources:pins.map(p=>p.revisionDigest)});
  const reuse=files=>{assert.equal(recipientLocalReuse(read(b,'state')),revision);const expected=fence();assert.ok(correctionFenceAllows(expected,remoteAvailable?{...expected,state:read(a,'notice')?'blocked':'current'}:null));const imported=b.prepare('SELECT data FROM staged WHERE id=?').get('knowledge').data;const recipe=b.prepare('SELECT data FROM staged WHERE id=?').get('workflow').data;assert.equal(hash(imported),candidate);assert.equal(hash(recipe),workflowPin.revisionDigest);return run(imported,recipe,files);};
  assert.deepEqual(reuse(['worker.ts','recipient.secret','README.md']),['recipient.secret']);
  remoteAvailable=false;assert.throws(()=>reuse(['recipient.secret']));remoteAvailable=true;
  const notice={kind:'correction',id:'notice-1',target:pin,noticeReceipt:hash('notice'),authorityReceipt:hash('donor-authority'),correction:'retracted',replacement:null};
  const noticeBytes=bytes({command:notice,proof:proof(donor,notice)}), noticeDigest=hash(noticeBytes), deliveryId='delivery-1';
  put(a,'notice',{digest:noticeDigest,bytes:noticeBytes.toString('base64'),deliveryId,state:'queued',fence:0});assert.throws(()=>reuse(['recipient.secret']));
  const owns=c=>read(a,'notice').state==='leased'&&String(read(a,'notice').fence)===c.fence;
  const update=(c,state)=>{if(!owns(c))return false;put(a,'notice',{...read(a,'notice'),state});return true;};
  const deliveryPort={async claim(){const row=read(a,'notice');if(row.state!=='queued')return null;put(a,'notice',{...row,state:'leased',fence:row.fence+1});return {fence:String(row.fence+1),packet:{deliveryId:row.deliveryId,recipient:scope,noticeDigest:row.digest,noticeBytes:new Uint8Array(Buffer.from(row.bytes,'base64'))}};},
  async dispatch(c){assert.ok(owns(c));const prior=read(b,'correction-receipt');if(prior)return prior.receipt;const data=JSON.parse(Buffer.from(c.packet.noticeBytes));assert.ok(authentic(donor,{scope,command:data.command},data.proof));const leaf=hash('derived-recipient-method');const mapped=mapCorrection([{revision:pin.revisionDigest,aliases:[],dependsOn:[]},{revision:workflowPin.revisionDigest,aliases:[],dependsOn:[]},{revision:leaf,aliases:[],dependsOn:[pin.revisionDigest,workflowPin.revisionDigest]}],pin.revisionDigest);assert.deepEqual(mapped.affected,[pin.revisionDigest,leaf].sort());
    b.exec('BEGIN IMMEDIATE');let receipt;try{assert.deepEqual(await apply(data.command,data.proof,true),{state:'correction_recorded',quarantined:true});put(b,'quarantine',mapped.affected);const body={deliveryId,recipient:scope,noticeDigest,outcome:'recorded'};const sig=signature(recipient,body);receipt={...body,receiptDigest:hash(sig)};put(b,'correction-receipt',{receipt,sig});b.exec('COMMIT');}catch(e){b.exec('ROLLBACK');throw e;}if(loseCorrection){loseCorrection=false;throw Error('lost correction ack');}return receipt;},
  async authenticate(c,r){const stored=read(b,'correction-receipt');const {receiptDigest,...body}=r;return equal(stored.receipt,r)&&hash(stored.sig)===receiptDigest&&authentic(recipient,body,stored.sig);},async complete(c){return update(c,'recorded');},async retry(c){return update(c,'queued');},async hold(c){return update(c,'held');}};
  assert.equal(await deliverCorrection(deliveryPort),'retry');reopen();assert.equal(await deliverCorrection(deliveryPort),'recorded');assert.equal(await deliverCorrection(deliveryPort),'idle');
  assert.equal(recipientLocalReuse(read(b,'state')),null);assert.deepEqual(read(b,'quarantine'),[pin.revisionDigest,hash('derived-recipient-method')].sort());assert.ok(!read(b,'quarantine').includes(workflowPin.revisionDigest));assert.throws(()=>reuse(['recipient.secret']));assert.equal(b.prepare('SELECT count(*) n FROM originals').get().n,3);assert.equal(b.prepare('SELECT receipt FROM originals WHERE id=?').get('accept:accept-1').receipt,originalReceipt);
  assert.deepEqual(await apply(accept,proof(recipient,accept)),{state:'accepted',revision});assert.equal(recipientLocalReuse(read(b,'state')),null);
  revoked=true;assert.deepEqual(await coordinateKnowledgeFork(forkPort,dest,request),refused);assert.deepEqual(await apply(accept,proof(recipient,accept)),refused);
});
